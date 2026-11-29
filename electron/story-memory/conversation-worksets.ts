import { createHash } from 'node:crypto'
import { getAgentResultHash, isAgentResultReference } from '../../src/shared/agent-result-reference'
import type { ConversationWorksetView } from '../../src/shared/conversation-pilot'
import type { ChatBranchSnapshot } from '../../src/core'
import type { MemoryWorksetReceipt, MemoryWorksets } from './worksets'

type Snapshot = { source: ChatBranchSnapshot; archive: string | null; recovered?: true }
type VerifyTool = (contentHash: string) => boolean
const MAX_TEXT = 2_000
const MAX_TOOL_CALLS = 128

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** 只从已提交的可见视图恢复最后一个用户回合，不采纳模型自报的任务状态或回执。 */
function readTurn(messages: (Record<string, unknown> | null)[], conversationId: string) {
  let lastUser = messages.length - 1
  while (lastUser >= 0 && messages[lastUser]?.role !== 'user') lastUser--
  const user = messages[lastUser]
  if (!user || typeof user.id !== 'string' || !user.id || typeof user.content !== 'string' || !user.content.trim()) return null
  // 旧归档允许重复消息 ID，同一 ID 按出现序号分开，任务身份不随内容编辑改变。
  const occurrence = messages.slice(0, lastUser).filter(message => message?.role === 'user' && message.id === user.id).length
  const taskId = createHash('sha256').update(JSON.stringify([user.id, occurrence])).digest('hex')
  const replies = messages.slice(lastUser + 1).filter(message => message?.role === 'assistant')
  const lastReply = replies.at(-1)
  const receipts = new Set<string>()
  const nextSteps = new Set<string>()
  const unresolved = new Set<string>()
  for (const reply of replies) {
    if (!reply || !Array.isArray(reply.toolCalls)) continue
    for (const rawCall of reply.toolCalls.slice(0, MAX_TOOL_CALLS)) {
      const call = asRecord(rawCall)
      if (!call) continue
      const name = typeof call.toolName === 'string' ? call.toolName.slice(0, MAX_TEXT).trim() : ''
      if (call.status === 'completed' && isAgentResultReference(call.resultReference)
        && call.resultReference.conversationId === conversationId) {
        const hash = getAgentResultHash(call.resultReference.uri)
        if (hash && receipts.size < MAX_TOOL_CALLS) receipts.add(hash)
      } else if (name && call.status === 'failed' && unresolved.size < MAX_TOOL_CALLS) unresolved.add(name)
      else if (name && ['running', 'pending', 'waiting_confirm'].includes(String(call.status)) && nextSteps.size < MAX_TOOL_CALLS) {
        nextSteps.add(name)
      }
    }
  }
  const toolReceipts: MemoryWorksetReceipt[] = [...receipts].map(receiptId => ({ kind: 'tool', receiptId }))
  return { taskId, complete: Boolean(lastReply && lastReply.streaming !== true && !lastReply.error
    && typeof lastReply.content === 'string' && lastReply.content.trim() && nextSteps.size === 0 && unresolved.size === 0), snapshot: {
    goal: user.content.trim().slice(0, MAX_TEXT), constraints: [], receipts: toolReceipts,
    nextSteps: [...nextSteps], unresolved: [...unresolved], sources: [],
  } }
}

/** 保存和重读共享同一投影入口，恢复只返回描述与已核验回执，不启动工具。 */
export function projectConversationWorkset(store: MemoryWorksets, state: Snapshot, verifyTool: VerifyTool, atMs: number): ConversationWorksetView | undefined {
  const { projectId, conversationId, branchId, revision } = state.source
  if (!projectId || state.recovered) return
  const scope = { projectId, storyBranchId: 'main', conversationId, conversationBranchId: branchId }
  const archive = state.archive === null ? null : asRecord(JSON.parse(state.archive))
  if (state.archive !== null && (archive?.id !== conversationId || !Array.isArray(archive.messages))) return
  const messages = (archive?.messages as unknown[] | undefined)?.map(asRecord) ?? []
  const projection = readTurn(messages, conversationId)
  // 空聊天可能来自撤回，损坏的用户回合没有资格关闭旧任务。
  if (!projection && messages.some(message => message?.role === 'user')) return
  const result = store.recordConversationProjection(scope, revision, projection, atMs, {
    sourceCurrent: () => false,
    receiptCurrent: receipt => receipt.kind === 'tool' && verifyTool(receipt.receiptId),
  })
  if (result.status !== 'active' && result.status !== 'archived') return
  return { taskId: result.key.taskId, status: result.status, revision: result.revision,
    goal: result.snapshot.goal, toolReceiptCount: result.snapshot.receipts.length,
    nextSteps: result.snapshot.nextSteps, unresolved: result.snapshot.unresolved }
}
