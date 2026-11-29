import { createModelCapabilitySnapshot, planRequestBudget } from '../core'
import type { LLMFailureCode, LLMRequest, ModelProfile } from './ipc-channels'
import { clampMaxTokens } from './llm-constants'
import { LLMNativeInputError, providerRequestInput } from './llm-native-input'
import { t } from './locale'

const encoder = new TextEncoder()

export class LLMRequestBudgetError extends Error {
  readonly code: LLMFailureCode = 'context_budget_exceeded'

  constructor(message: string) {
    super(message)
    this.name = 'LLMRequestBudgetError'
  }
}

/** 把 IPC 携带的错误码恢复为业务错误，便于调用者区分本地拒绝和厂商失败。 */
export function llmRequestError(message: string, code?: LLMFailureCode): Error {
  if (code === 'invalid_request_input') return new LLMNativeInputError()
  return code === 'context_budget_exceeded' ? new LLMRequestBudgetError(message) : new Error(message)
}

export type VerifiedModelRequestLimits = NonNullable<Parameters<typeof createModelCapabilitySnapshot>[1]>

export function snapshotModelRequestLimits(model?: ModelProfile, verified = model?.verifiedRequestLimits) {
  return createModelCapabilitySnapshot({
    contextWindow: model?.contextWindowSource === 'fallback' ? undefined : model?.contextWindow,
    maxInputTokens: model?.maxInputTokens,
    maxOutputTokens: model?.maxTokens,
  }, verified)
}

/** 按厂商输入封套的 UTF-8 字节估算，默认输出可收紧，显式预留保持固定。 */
export function planTextRequestOutput(
  model: ModelProfile, estimatedInputTokens: number, outputTokens: number, allowOutputReduction: boolean,
  verified?: VerifiedModelRequestLimits,
): number | undefined {
  const plan = planRequestBudget(snapshotModelRequestLimits(model, verified), {
    counting: 'estimated', requiredInputTokens: estimatedInputTokens, outputTokens,
    outputMode: allowOutputReduction ? 'fit-window' : 'fixed',
  })
  if (plan.fits && (allowOutputReduction || plan.outputTokens === outputTokens)) return plan.outputTokens
}

/** 渲染端合并配置和主进程回传的端点能力。实际发送仍由主进程终检。 */
export function preflightTextRequest(
  model: ModelProfile | undefined, messages: LLMRequest['messages'], maxTokens?: number, tools?: LLMRequest['tools'],
): LLMRequestBudgetError | LLMNativeInputError | undefined {
  if (!model) return
  try {
    const { input, imageTokenAdjustment } = providerRequestInput(model.protocol, messages, tools, model.inputTypes?.includes('image'))
    const inputCost = encoder.encode(JSON.stringify(input)).byteLength + imageTokenAdjustment
    const output = planTextRequestOutput(model, inputCost, clampMaxTokens(maxTokens, model.maxTokens), maxTokens === undefined)
    if (output === undefined) return new LLMRequestBudgetError(t('error.llmContextBudgetExceeded'))
  } catch (error) {
    if (error instanceof LLMNativeInputError) return error
    throw error
  }
}
