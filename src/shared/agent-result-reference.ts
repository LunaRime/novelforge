/** 全文保存的 UTF-16 长度上限，与 Agent 工具结果的现有截断规则一致。 */
export const AGENT_RESULT_MAX_CHARS = 512 * 1024

export interface AgentResultWriteReceipt {
  success: boolean
  path?: string
  sourceHash?: string
  error?: string
}

export function isAgentResultSourceHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
}
