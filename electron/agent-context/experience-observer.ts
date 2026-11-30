import { createHash } from 'node:crypto'
import type { ExperienceKind, ExperienceOutcome, ExperienceScope, ExperienceTaskKind } from '../../src/shared/experience-learning'
import { parsePilotArchive, recoverPilotOriginalView } from './pilot-archive'

export const EXPERIENCE_MERGE_MS = 30_000
const ACTION_LIMIT = 640
const MESSAGE_ID_LIMIT = 200
const ACTIVE_TOOLS = new Set(['pending', 'running', 'waiting_confirm'])

export interface ExperienceSignal {
  id: string
  candidateId: string
  messageId: string
  taskId: string
  kind: ExperienceKind
  situation: ExperienceTaskKind
  action: string
  outcome: ExperienceOutcome
  negative: boolean
  explicit: boolean
  lowRisk: boolean
  atMs: number
}

export interface ExperienceProjection {
  sourceId: string
  scope: ExperienceScope
  signals: ExperienceSignal[]
  completed: number
  failed: number
  completeSnapshot: boolean
}

export function experienceDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// 只识别作为整条用户消息开头的明确表单，引用中的「记住」不会被视为授权。
const PROJECT_REMEMBER = /^(?:请)?(?:本书|本项目|这个项目)?(?:请)?记住(?:\s*[:：,，]\s*|\s+)(.+)$/iu
const PROFILE_REMEMBER = /^(?:所有项目|跨项目)(?:都)?(?:请)?(?:记住|按这个偏好)(?:\s*[:：,，]\s*|\s+)(.+)$/iu
const WRITING_PREFERENCE = /^(?:写作偏好|偏好|writing preference|предпочтение)\s*[:：]\s*(.+)$/iu
const RETRACT_PREFERENCE = /^(?:撤回偏好|撤销偏好|withdraw preference|отозвать предпочтение)\s*[:：]\s*(.+)$/iu
const EN_PROJECT_REMEMBER = /^(?:for this (?:book|project),\s*)?(?:please\s+)?remember\s*:\s*(.+)$/iu
const EN_PROFILE_REMEMBER = /^for all projects,\s*(?:please\s+)?remember\s*:\s*(.+)$/iu
const RU_PROJECT_REMEMBER = /^(?:для (?:этой книги|этого проекта),\s*)?запомни\s*:\s*(.+)$/iu
const RU_PROFILE_REMEMBER = /^для всех проектов,\s*запомни\s*:\s*(.+)$/iu

// 自动激活只允许一组明确的行文习惯。任意自由文本仍可由作者独立确认。
const SAFE_STYLE = /^(?:多用短句|少用感叹号|少用被动语态|使用第三人称|use short sentences|use fewer exclamation marks|use third person|использовать короткие предложения)$/iu
const OPPOSED_STYLE = /^(?:少用短句|多用感叹号|多用被动语态|使用第一人称|use longer sentences|use more exclamation marks|use first person|использовать длинные предложения)$/iu
const STYLE_GROUPS: Record<string, string> = {
  '少用短句': '多用短句', '多用感叹号': '少用感叹号', '多用被动语态': '少用被动语态', '使用第一人称': '使用第三人称',
  'use longer sentences': 'use short sentences', 'use more exclamation marks': 'use fewer exclamation marks', 'use first person': 'use third person',
  'использовать длинные предложения': 'использовать короткие предложения',
}

export function isSafeExperiencePreference(value: string): boolean {
  return SAFE_STYLE.test(value.normalize('NFKC').replace(/[。.!！]+$/u, '').trim())
}

function preference(content: string) {
  const line = content.trim()
  if (!line || line.length > ACTION_LIMIT + 80) return null
  const profile = PROFILE_REMEMBER.exec(line) ?? EN_PROFILE_REMEMBER.exec(line) ?? RU_PROFILE_REMEMBER.exec(line)
  const project = PROJECT_REMEMBER.exec(line) ?? EN_PROJECT_REMEMBER.exec(line) ?? RU_PROJECT_REMEMBER.exec(line)
  const retract = RETRACT_PREFERENCE.exec(line)
  const match = profile ?? project ?? retract ?? WRITING_PREFERENCE.exec(line)
  const action = match?.[1]?.trim()
  if (!action || action.length > ACTION_LIMIT || Array.from(action).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null
  const key = action.normalize('NFKC').toLowerCase().replace(/[。.!！]+$/u, '').trim()
  const opposed = Object.hasOwn(STYLE_GROUPS, key) && OPPOSED_STYLE.test(key)
  return { scope: profile ? 'profile' as const : 'project' as const, action,
    explicit: !!(profile || project), negative: !!retract || opposed,
    key: opposed ? STYLE_GROUPS[key] : key, lowRisk: SAFE_STYLE.test(key) }
}

/** 单个文件提案的真实编辑处置。只保留回执标识和作者明确输入的理由。 */
export function editProposalExperience(id: string, chapterId: string, decision: 'accepted' | 'rejected', atMs: number, reason?: string): ExperienceProjection {
  const sourceId = `edit:${id}`
  const action = reason?.trim() ?? ''
  return { sourceId, scope: 'project', completed: 0, failed: 0, completeSnapshot: true,
    signals: [{ id: experienceDigest([sourceId, decision]), candidateId: experienceDigest([sourceId]), messageId: id,
      taskId: chapterId, kind: 'edit-proposal', situation: 'revision', outcome: decision,
      action, explicit: false, lowRisk: false, negative: decision === 'rejected', atMs }] }
}

function validTime(time: unknown, fallback: number): number {
  return typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 && time <= fallback
    ? time : fallback
}

/** 从已提交视图观察用户原文与作者反馈。模型自评、工具权限和工具输出均不作为经验输入。 */
export function projectExperience(sourceId: string, raw: string, originals: string | null,
  { project, atMs }: { project: boolean; atMs: number }): { project?: ExperienceProjection; profile?: ExperienceProjection } | null {
  let view = parsePilotArchive(sourceId, raw)
  if (!view) return null
  const compressed = Array.isArray(view.data.compressed) && view.data.compressed.length > 0
  const expanded = compressed ? recoverPilotOriginalView(raw, originals, sourceId) : null
  if (expanded) view = parsePilotArchive(sourceId, expanded) ?? view
  const hasParent = typeof view.data.parentId === 'string' && Boolean(view.data.parentId)
  // 分叉复制的历史不能增加独立证据计数。旧分叉缺锚点时避免猜测原消息的归属。
  const forkAnchor = view.data.forkMessageId
  const forkAt = hasParent && typeof forkAnchor === 'string' ? view.messages.map(message => message.id).lastIndexOf(forkAnchor) : -1
  const forkCreated = typeof view.data.createdAt === 'number' ? view.data.createdAt : Number.POSITIVE_INFINITY
  const start = hasParent && forkAt < 0 ? view.messages.findIndex(message => message.role === 'user'
    && typeof message.createdAt === 'number' && message.createdAt > forkCreated) : forkAt + 1
  const completeSnapshot = !compressed || !!expanded
  const projectView: ExperienceProjection = { sourceId, scope: 'project', signals: [], completed: 0, failed: 0, completeSnapshot }
  const profileView: ExperienceProjection = { sourceId, scope: 'profile', signals: [], completed: 0, failed: 0, completeSnapshot }
  if (view.data.roleplayCharacter || start < 0) return { project: project ? projectView : undefined, profile: profileView }
  const turnStats = project ? projectView : profileView
  const merged = new Map<string, number>()
  const seenMessageIds = new Map<string, number>()
  let turn: { id: string; lastReply?: typeof view.messages[number] } | undefined

  function finishTurn() {
    const reply = turn?.lastReply
    if (!turn || !reply || reply.streaming === true ||
      (Array.isArray(reply.toolCalls) && reply.toolCalls.some(call => ACTIVE_TOOLS.has(call?.status)))) return
    if (reply.error) turnStats.failed++
    else if (reply.content.trim()) turnStats.completed++
    if (!project || reply.error || !reply.content.trim() || (reply.feedback !== 'up' && reply.feedback !== 'down')
        || !reply.id || reply.id.length > MESSAGE_ID_LIMIT) return
    // 赞踩只证明这一次回答的作者反馈，不能推成普遍偏好或提案采纳。
    const id = experienceDigest([sourceId, turn.id, reply.id, 'feedback'])
    projectView.signals.push({ id, candidateId: id, messageId: reply.id, taskId: turn.id, kind: 'feedback',
      situation: 'conversation', action: '', outcome: reply.feedback === 'up' ? 'accepted' : 'rejected',
      negative: reply.feedback === 'down', explicit: false, lowRisk: false, atMs: validTime(reply.createdAt, atMs) })
  }

  for (const message of view.messages.slice(start)) {
    if (message.role === 'assistant' && turn) turn.lastReply = message
    if (message.role !== 'user') continue
    finishTurn()
    if (!message.id || message.id.length > MESSAGE_ID_LIMIT) {
      turn = undefined
      continue
    }
    const occurrence = seenMessageIds.get(message.id) ?? 0
    seenMessageIds.set(message.id, occurrence + 1)
    turn = { id: experienceDigest([sourceId, message.id, occurrence]) }
    const pref = preference(message.content)
    if (!pref || (pref.scope === 'project' && !project)) continue
    const candidateId = experienceDigest(['preference', pref.scope, pref.key])
    const observedAt = validTime(message.createdAt, atMs)
    const duplicateKey = `${candidateId}:${pref.negative}:${pref.explicit}`
    const previous = merged.get(duplicateKey)
    // 第一条保留为独立证据，同一会话内的连续重申在 30 秒内只计一次。
    if (previous !== undefined && observedAt >= previous && observedAt - previous < EXPERIENCE_MERGE_MS) continue
    merged.set(duplicateKey, observedAt)
    const target = pref.scope === 'project' ? projectView : profileView
    target.signals.push({ id: experienceDigest([sourceId, turn.id, candidateId]), candidateId, messageId: message.id, taskId: turn.id,
      atMs: observedAt, kind: 'preference', situation: 'writing', action: pref.action, outcome: 'requested',
      explicit: pref.explicit, negative: pref.negative, lowRisk: pref.lowRisk })
  }
  finishTurn()
  return { project: project ? projectView : undefined, profile: profileView }
}
