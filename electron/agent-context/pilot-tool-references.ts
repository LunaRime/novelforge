import { isAbsolute } from 'node:path'
import {
  AGENT_RESULT_URI_PREFIX, getAgentResultHash, isAgentResultConversationId,
  isAgentResultReference, isAgentResultSourceHash, type AgentResultReference,
} from '../../src/shared/agent-result-reference'

export interface PilotLegacyToolResultReference {
  path: string
  sourceHash: string
  conversationId: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function parse(raw: string): unknown {
  try { return JSON.parse(raw) } catch { return null }
}

function* completedCalls(raw: unknown) {
  for (const item of asArray(raw)) {
    const call = asRecord(item)
    if (call?.status === 'completed' && typeof call.id === 'string' && call.id.length > 0) yield call
  }
}

function* completedMessageCalls(raw: unknown) {
  for (const item of asArray(raw)) {
    const message = asRecord(item)
    if (message?.role === 'assistant') yield* completedCalls(message.toolCalls)
  }
}

/** 只遍历归档和分卷已定义的字段，跳过文本、摘要和不认识的扩展数据。 */
function* storedToolCalls(raw: unknown) {
  if (Array.isArray(raw)) {
    yield* completedMessageCalls(raw)
    return
  }
  const root = asRecord(raw)
  if (!root) return
  yield* completedMessageCalls(root.messages)
  // 单独存入账本的子会话也有自己的工具回执列表。
  if (typeof root.id === 'string' && typeof root.taskId === 'string') yield* completedCalls(root.toolCalls)
  for (const item of asArray(root.compressed)) {
    const batch = asRecord(item)
    if (typeof batch?.batch === 'number' && Number.isSafeInteger(batch.batch) && batch.batch > 0) {
      yield* completedMessageCalls(batch.original)
    }
  }
  for (const item of asArray(root.rewound)) {
    const entry = asRecord(item)
    if (typeof entry?.messageId === 'string') yield* completedMessageCalls(entry.messages)
  }
  for (const item of asArray(root.subSessions)) {
    const session = asRecord(item)
    if (typeof session?.id !== 'string') continue
    yield* completedMessageCalls(session.messages)
    yield* completedCalls(session.toolCalls)
  }
  const batches = root.version === 1 ? asRecord(root.batches) : null
  if (batches) {
    for (const [key, messages] of Object.entries(batches)) {
      if (/^[1-9][0-9]*$/u.test(key) && Number.isSafeInteger(Number(key))) yield* completedMessageCalls(messages)
    }
  }
}

function legacyReference(value: unknown): PilotLegacyToolResultReference | null {
  const reference = asRecord(value)
  if (!reference || reference.uri !== undefined || typeof reference.path !== 'string' || !isAbsolute(reference.path)
      || !isAgentResultSourceHash(reference.sourceHash) || !isAgentResultConversationId(reference.conversationId)) return null
  return { path: reference.path, sourceHash: reference.sourceHash, conversationId: reference.conversationId }
}

export function collectPilotToolReferences(raw: string): AgentResultReference[] {
  const references = new Map<string, AgentResultReference>()
  for (const call of storedToolCalls(parse(raw))) {
    const reference = call.resultReference
    if (isAgentResultReference(reference)) {
      const { conversationId, uri } = reference
      references.set(`${conversationId}:${uri}`, { conversationId, uri })
    }
  }
  return [...references.values()]
}

/** 旧路径连同明确记录的归属和哈希一并交给主进程核验。 */
export function collectPilotLegacyToolReferences(raw: string): PilotLegacyToolResultReference[] {
  const references = new Map<string, PilotLegacyToolResultReference>()
  for (const call of storedToolCalls(parse(raw))) {
    const reference = legacyReference(call.resultReference)
    if (reference) references.set(`${reference.conversationId}:${reference.sourceHash}:${reference.path}`, reference)
  }
  return [...references.values()]
}

/** 分叉调用方传入可达历史已验证的哈希和旧路径，未确认引用的值保持原样。 */
export function rewritePilotToolReferences(
  raw: string, ownerConversationId: string, childConversationId: string, verified: ReadonlySet<string>,
  verifiedLegacyPaths?: ReadonlySet<string>,
): string {
  if (verified.size === 0 || !isAgentResultConversationId(ownerConversationId)
      || !isAgentResultConversationId(childConversationId)) return raw
  const root = parse(raw)
  let changed = false
  for (const call of storedToolCalls(root)) {
    const reference = call.resultReference
    const legacy = legacyReference(reference)
    if (legacy && !verifiedLegacyPaths?.has(legacy.path)) continue
    const typed = isAgentResultReference(reference)
    if (typed && ownerConversationId === childConversationId) continue
    const owner = typed ? reference.conversationId : legacy?.conversationId
    const hash = typed ? getAgentResultHash(reference.uri) : legacy?.sourceHash
    if (owner !== ownerConversationId || !hash || !verified.has(hash)) continue
    call.resultReference = { uri: `${AGENT_RESULT_URI_PREFIX}${hash}`, conversationId: childConversationId }
    changed = true
  }
  return changed ? JSON.stringify(root) : raw
}
