import type { LLMRequest, ModelProfile } from '../shared/ipc-channels'
import { preflightTextRequest } from '../shared/llm-request-budget'
import { t } from '../shared/locale'
import type { TavernContext, TavernTable } from '../shared/tavern'
import { formatChapterCharacterRules } from './characters/chapter-character-context'
import { appendOutputLanguage } from './prompt-templates'
import { buildRoleplaySystemPrompt } from './roleplay-prompt'

/** 先按当前席位重建可见对白，再按整轮裁剪。私语和回复共享受众。 */
export function tavernRequest(table: TavernTable, context: TavernContext, model: ModelProfile): LLMRequest {
  const last = table.turns.at(-1)
  const uid = context.uid ?? table.characterUid
  if (!last || last.status !== 'pending' || last.modelId !== model.id || last.sourceHash !== context.sourceHash
    || (last.responder ?? table.characterUid) !== uid || (last.privateTo != null && last.privateTo !== uid)) {
    throw new Error(t('tavern.interrupted'))
  }
  const system = appendOutputLanguage([buildRoleplaySystemPrompt({ name: context.name }), t('tavern.prompt'),
    formatChapterCharacterRules(context.rules)].filter(Boolean).join('\n'))
  const scene = { place: table.place, chapter: table.chapter, author: table.author, tone: context.tone,
    evidence: context.evidence, present: context.cast?.map(member => member.name) }
  const turns = table.turns.filter(turn => turn.privateTo == null || turn.privateTo === uid)
    .filter(turn => !turn.departing)
    .map(({ kind, text, speaker, reply, privateTo }) => ({ kind, text, ...(privateTo ? { private: true } : {}),
      ...(reply ? { speaker, reply } : {}) }))
  const snapshot = (start: number): LLMRequest['messages'] => [
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify({ ...scene, turns: turns.slice(start) }) },
  ]
  // 长桌按完整回合二分查找可装入的最长后缀，不反复累加整本原文的估算开销。
  let left = 0
  let right = turns.length - 1
  while (left < right) {
    const mid = Math.floor((left + right) / 2)
    if (preflightTextRequest(model, snapshot(mid))) left = mid + 1
    else right = mid
  }
  const messages = snapshot(left)
  const error = preflightTextRequest(model, messages)
  if (error) throw error
  return { modelId: model.id, stream: true, messages }
}
