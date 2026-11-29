/** 全文保存的 UTF-16 长度上限，与 Agent 工具结果的现有截断规则一致。 */
export const AGENT_RESULT_MAX_CHARS = 512 * 1024
export const AGENT_RESULT_URI_PREFIX = 'agent-result://'

export interface AgentResultReference {
  uri: string
  conversationId: string
}

export interface AgentResultWriteReceipt {
  success: boolean
  path?: string
  sourceHash?: string
  reference?: AgentResultReference
  error?: string
}

export function isAgentResultSourceHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
}

export function getAgentResultHash(uri: unknown): string | undefined {
  if (typeof uri !== 'string' || !uri.startsWith(AGENT_RESULT_URI_PREFIX)) return
  const hash = uri.slice(AGENT_RESULT_URI_PREFIX.length)
  return isAgentResultSourceHash(hash) ? hash : undefined
}

export function isAgentResultConversationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(value)
}

export function isAgentResultReference(value: unknown): value is AgentResultReference {
  if (!value || typeof value !== 'object') return false
  const ref = value as Partial<AgentResultReference>
  return getAgentResultHash(ref.uri) !== undefined && isAgentResultConversationId(ref.conversationId)
}
