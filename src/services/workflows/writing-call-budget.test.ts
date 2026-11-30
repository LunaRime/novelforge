import { expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../shared/ipc-channels'
import type { WorkflowContext } from '../../shared/workflow-types'
import { reserveWritingCall } from './writing-call-budget'
import { WorkflowWaitingForAuthor } from './workflow-waiting'

const messages = [{ role: 'user' as const, content: '核对正文' }]
const model = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', modelName: 'gpt-4o-mini',
  maxTokens: 1024, contextWindow: 8192 } as ModelProfile

it('先保存调用占用，再接受审稿实耗，恢复后继续使用同一额度', async () => {
  const persist = vi.fn(async () => {})
  const context: WorkflowContext = { data: {}, cancelled: false, writingCallLimits: { maxCalls: 1 }, persist }
  const reservation = await reserveWritingCall(context, model, messages, 'review')
  expect(persist).toHaveBeenCalledOnce()
  reservation?.settle({ promptTokens: 35, completionTokens: 12, totalTokens: 47 })
  expect(context.data['writing-call-ledger']).toMatchObject({ calls: 1, usage: { review: { calls: 1, input: 35, output: 12, unmeasured: 0 } } })
  const restarted = { ...context, data: structuredClone(context.data) }
  await expect(reserveWritingCall(restarted, model, messages, 'rewrite')).rejects.toBeInstanceOf(WorkflowWaitingForAuthor)
  expect(persist).toHaveBeenCalledOnce()
})

it('金额上限为零或网关缺价时不发出任何计费意图', async () => {
  const persist = vi.fn(async () => {})
  const context: WorkflowContext = { data: {}, cancelled: false, writingCallLimits: { maxCalls: 2, maxCostUsd: 0 }, persist }
  await expect(reserveWritingCall(context, model, messages, 'draft')).rejects.toBeInstanceOf(WorkflowWaitingForAuthor)
  context.writingCallLimits!.maxCostUsd = 0.01
  await expect(reserveWritingCall(context, { ...model, baseUrl: 'https://example.test' }, messages, 'draft'))
    .rejects.toBeInstanceOf(WorkflowWaitingForAuthor)
  expect(persist).not.toHaveBeenCalled()
  expect(await reserveWritingCall(context, model, messages, 'draft')).toMatchObject({ maxTokens: 1024 })
})
