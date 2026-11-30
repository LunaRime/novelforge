import type { ModelProfile, LLMRequest, TokenUsage } from '../../shared/ipc-channels'
import { providerTextInput } from '../../shared/llm-text-input'
import { planTextRequestOutput } from '../../shared/llm-request-budget'
import { clampMaxTokens } from '../../shared/llm-constants'
import { learningModelPrices } from '../../shared/model-prices'
import { t } from '../../shared/locale'
import type { WorkflowContext } from '../../shared/workflow-types'
import { WorkflowWaitingForAuthor } from './workflow-waiting'

export interface WritingCallLimits { maxCalls: number; maxCostUsd?: number }
type Stage = 'draft' | 'review' | 'rewrite'
type Usage = { calls: number; input: number; output: number; unmeasured: number }
type Ledger = { calls: number; costMicros: number; usage: Partial<Record<Stage, Usage>> }
const ledgerKey = 'writing-call-ledger'

export async function reserveWritingCall(
  context: WorkflowContext | undefined, model: ModelProfile | undefined,
  messages: LLMRequest['messages'], stage: Stage | undefined,
) {
  const limits = context?.writingCallLimits
  if (!context || !limits || !stage) return undefined
  const ledger = (context.data[ledgerKey] ??= { calls: 0, costMicros: 0, usage: {} }) as Ledger
  const budgetPause = () => new WorkflowWaitingForAuthor(t('writingReview.budgetPaused'))
  if (ledger.calls >= limits.maxCalls) throw budgetPause()

  // 金额按未命中缓存的报价预留。供应商未返回用量时保留预留额，避免重试超支。
  let maxTokens: number | undefined
  let reserved = 0
  const prices = model ? learningModelPrices(model) : null
  if (limits.maxCostUsd !== undefined) {
    if (!model || !prices) throw budgetPause()
    const input = new TextEncoder().encode(JSON.stringify(providerTextInput(model.protocol, messages))).byteLength
    maxTokens = planTextRequestOutput(model, input, clampMaxTokens(undefined, model.maxTokens), true)
    if (!maxTokens) throw budgetPause()
    reserved = Math.ceil(input * prices.input + maxTokens * prices.output)
    if (ledger.costMicros + reserved > Math.floor(limits.maxCostUsd * 1_000_000)) throw budgetPause()
  }

  const totals = ledger.usage[stage] ??= { calls: 0, input: 0, output: 0, unmeasured: 0 }
  ledger.calls++
  totals.calls++
  totals.unmeasured++
  ledger.costMicros += reserved
  try { await context.persist?.() }
  catch { throw budgetPause() }
  if (context.cancelled) throw new Error(t('error.workflowCancelled'))

  return {
    maxTokens,
    settle(usage?: TokenUsage) {
      if (!usage || !Number.isSafeInteger(usage.promptTokens) || usage.promptTokens < 0
        || !Number.isSafeInteger(usage.totalTokens) || usage.totalTokens < usage.promptTokens) return
      const output = usage.totalTokens - usage.promptTokens
      totals.input += usage.promptTokens
      totals.output += output
      totals.unmeasured--
      if (prices && limits.maxCostUsd !== undefined) {
        ledger.costMicros += Math.ceil(usage.promptTokens * prices.input + output * prices.output) - reserved
      }
    },
  }
}
