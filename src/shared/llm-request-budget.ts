import { createModelCapabilitySnapshot } from '../core'
import type { LLMFailureCode, ModelProfile } from './ipc-channels'

export class LLMRequestBudgetError extends Error {
  readonly code: LLMFailureCode = 'context_budget_exceeded'

  constructor(message: string) {
    super(message)
    this.name = 'LLMRequestBudgetError'
  }
}

/** 把 IPC 携带的错误码恢复为业务错误，便于调用者区分本地拒绝和厂商失败。 */
export function llmRequestError(message: string, code?: LLMFailureCode): Error {
  return code === 'context_budget_exceeded' ? new LLMRequestBudgetError(message) : new Error(message)
}

export function snapshotModelRequestLimits(model?: ModelProfile) {
  return createModelCapabilitySnapshot({
    contextWindow: model?.contextWindowSource === 'fallback' ? undefined : model?.contextWindow,
    maxInputTokens: model?.maxInputTokens,
    maxOutputTokens: model?.maxTokens,
  })
}
