import type { ExperienceScope } from '../../src/shared/experience-learning'
import type { GlobalConfig } from '../../src/shared/ipc-channels'
import { resolveLearningExperimentSettings } from '../../src/shared/learning-experiments'
import { EXPERIENCE_MERGE_MS, editProposalExperience, projectExperience, type ExperienceProjection } from '../agent-context/experience-observer'
import { runPaidLearning } from '../learning/experiment-runtime'
import { DEFAULT_GLOBAL_CONFIG, GLOBAL_CONFIG_PATH, NOVELFORGE_HOME, readJsonFile } from '../utils/config-utils'
import { logger } from '../utils/logger'
import { openProfileExperience } from './experience-profile'
import { openProjectStoryMemory } from './project'
import type { ExperienceStore } from './experience-store'

export type ProjectExperienceScope = { root: string; id: string; current: () => boolean }
type Destination = { scope: 'profile' } | { scope: 'project'; project: ProjectExperienceScope }
const profileDest = { scope: 'profile' } as const
const timers = new Map<string, ReturnType<typeof setTimeout>>()

function configuration() {
  return readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
}

export function experienceSettings() {
  return resolveLearningExperimentSettings(configuration()?.learningExperiments)
}

export function withExperience<T>(destination: Destination, create: boolean, action: (store: ExperienceStore) => T): T | null {
  if (destination.scope === 'profile') {
    const repo = openProfileExperience(NOVELFORGE_HOME, create)
    if (!repo) return null
    try { return action(repo.store) }
    finally { repo.close() }
  }
  const project = destination.project
  if (!project.current()) return null
  const repo = openProjectStoryMemory(project.root, project.id, create)
  if (!repo) return null
  try { return action(repo.experience()) }
  finally { repo.close() }
}

export function experienceDestination(scope: ExperienceScope, project?: ProjectExperienceScope | null): Destination | null {
  if (scope === 'profile') return profileDest
  return scope === 'project' && project ? { scope, project } : null
}

/** 在状态读取、保存及重试路径从原文派生。关闭时仍允许删除已经派生的证据。 */
export function applyExperienceArchive(destination: Destination, sourceId: string, archive: string | null, originals: string | null,
  projectBound: boolean): boolean {
  const now = Date.now()
  if (archive === null) {
    withExperience(destination, false, store => store.withdraw(sourceId, now))
    return true
  }
  if (!experienceSettings().localExperience) return false
  const parsed = projectExperience(sourceId, archive, originals, { project: projectBound, atMs: now })
  const projected = parsed?.[destination.scope]
  return projected ? applyExperienceProjection(destination, projected, now) : false
}

export function applyExperienceProjection(destination: Destination, projected: ExperienceProjection, now: number): boolean {
  if (!experienceSettings().localExperience) return false
  const create = projected.signals.length > 0 || projected.completed > 0 || projected.failed > 0
  const changed = withExperience(destination, create, store => store.apply(projected, now))
  if (changed) scheduleExperience(destination, EXPERIENCE_MERGE_MS)
  // 没有可保存的内容时，允许确认空投递。
  return changed !== null || !create
}

/** 只由真实的编辑器保存或作者拒绝回执调用。失败不影响已经提交的稿件。 */
export function recordFileExperience(project: ProjectExperienceScope, id: string, chapterId: string,
  decision: 'accepted' | 'rejected', reason?: string): void {
  try {
    if (!experienceSettings().localExperience) return
    const now = Date.now()
    const projection = editProposalExperience(id, chapterId, decision, now, reason)
    withExperience({ scope: 'project', project }, true, store => store.apply(projection, now))
  } catch {
    logger.warn('StoryMemory', '暂未记录编辑提案的作者处置')
  }
}

export async function extractExperience(destination: Destination, id: string, modelId: string): Promise<boolean> {
  const settings = experienceSettings()
  if (!settings.localExperience || !settings.paidExperience || typeof modelId !== 'string' || !modelId || modelId.length > 160) return false
  const target = withExperience(destination, false, store => store.extractionTarget(id, Date.now()))
  if (!target) return false
  const result = await runPaidLearning({ kind: 'experience', modelId, sourceKey: target.sourceKey, input: target.text })
  const current = experienceSettings()
  if (result.status !== 'completed' || !current.localExperience || !current.paidExperience) return false
  let output: unknown
  try { output = JSON.parse(result.content) }
  catch { return false }
  if (typeof output !== 'object' || output === null || !('suggestion' in output)
    || typeof output.suggestion !== 'string' || Object.keys(output).length !== 1) return false
  const suggestion = output.suggestion
  // 提炼是供作者查看的候选文字。发布前核对同一份证据，原规则和权限保持原状。
  return withExperience(destination, false, store => store.storeSuggestion(id, target.evidence, suggestion, Date.now())) === true
}

/** 本地候选本身是持久任务，定时器只负责唤醒。打开同一范围即可重启尚未处理的任务。 */
export function scheduleExperience(destination: Destination, delay = 0): void {
  const settings = experienceSettings()
  if (!settings.localExperience || !settings.paidExperience) return
  const key = destination.scope === 'profile' ? 'profile' : destination.project.id
  if (timers.has(key) || timers.size >= 16) return
  const timer = setTimeout(() => {
    timers.delete(key)
    void (async () => {
      const modelId = configuration()?.defaultModelId
      if (!modelId) return
      const selection = withExperience(destination, false, store => store.list(Date.now(), experienceSettings().automaticExperienceActivation))
      const pending = selection?.entries.find(entry => entry.canExtract)
      if (pending && await extractExperience(destination, pending.id, modelId)) scheduleExperience(destination, 500)
    })().catch(() => logger.warn('StoryMemory', '暂未运行经验提炼任务'))
  }, delay)
  timer.unref()
  timers.set(key, timer)
}
