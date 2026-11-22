const UNKNOWN_CONTEXT_WINDOW = 8192

type ReasoningAccounting = 'output' | 'additional-context' | 'unknown'

interface ModelLimits {
  contextWindow?: number
  maxInputTokens?: number
  maxOutputTokens?: number
}

export interface ModelCapabilitySnapshot extends Readonly<ModelLimits> {
  readonly contextWindow: number
  readonly capabilitySource: 'configured' | 'verified' | 'fallback'
  readonly reasoningAccounting: ReasoningAccounting
}

function knownLimit(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function mergeLimits(configured?: number, verified?: number): number | undefined {
  const limit = Math.min(knownLimit(configured) ?? Infinity, knownLimit(verified) ?? Infinity)
  return Number.isFinite(limit) ? limit : undefined
}

/** 以实际请求端点为单位建立快照。用户配置可以收紧端点已核验的硬限制。 */
export function createModelCapabilitySnapshot(
  configured: ModelLimits = {},
  verified: ModelLimits & { reasoningAccounting?: ReasoningAccounting } = {},
): ModelCapabilitySnapshot {
  const contextWindow = mergeLimits(configured.contextWindow, verified.contextWindow)
  const capabilitySource = contextWindow === undefined
    ? 'fallback'
    : contextWindow === knownLimit(verified.contextWindow) ? 'verified' : 'configured'
  return {
    contextWindow: contextWindow ?? UNKNOWN_CONTEXT_WINDOW,
    maxInputTokens: mergeLimits(configured.maxInputTokens, verified.maxInputTokens),
    maxOutputTokens: mergeLimits(configured.maxOutputTokens, verified.maxOutputTokens),
    capabilitySource,
    reasoningAccounting: verified.reasoningAccounting ?? 'unknown',
  }
}

interface RequestBudgetInput {
  counting: 'measured' | 'estimated'
  outputTokens: number
  /** 默认输出可随完整输入缩小，显式预留仍用固定额度校验。 */
  outputMode?: 'fixed' | 'fit-window'
  reasoningTokens?: number
  /** 序列化后的完整必需输入，包含消息封套、工具定义和已计量附件。 */
  requiredInputTokens: number
  historyFraction?: number
}

export function planRequestBudget(capability: ModelCapabilitySnapshot, input: RequestBudgetInput) {
  const { contextWindow, maxInputTokens, maxOutputTokens, reasoningAccounting } = capability
  const { counting, requiredInputTokens, reasoningTokens = 0, historyFraction = 1 } = input
  const safetyTokens = counting === 'measured'
    ? Math.max(256, Math.ceil(contextWindow * 0.03))
    : Math.max(512, Math.ceil(contextWindow * 0.15))
  // 推理已包含在输出上限时只预留一次。未知口径下仍为调用方明确给出的推理量预留窗口。
  const extraReasoning = reasoningAccounting === 'output' ? 0 : reasoningTokens
  const outputRoom = input.outputMode === 'fit-window'
    ? Math.max(0, contextWindow - extraReasoning - safetyTokens - requiredInputTokens)
    : Infinity
  const outputTokens = Math.min(knownLimit(input.outputTokens) ?? 0, maxOutputTokens ?? Infinity, outputRoom)
  const availableInWindow = contextWindow - outputTokens - extraReasoning - safetyTokens
  const inputLimit = Math.max(0, Math.min(maxInputTokens ?? Infinity, availableInWindow))
  const fits = outputTokens > 0
    && Number.isSafeInteger(reasoningTokens) && reasoningTokens >= 0
    && Number.isSafeInteger(requiredInputTokens) && requiredInputTokens >= 0
    && availableInWindow >= 0 && requiredInputTokens <= inputLimit
  const remainingInputTokens = fits ? inputLimit - requiredInputTokens : 0
  const fraction = Number.isFinite(historyFraction) ? Math.max(0, Math.min(historyFraction, 1)) : 0
  return { counting, outputTokens, safetyTokens, inputLimit, remainingInputTokens, historyLimit: Math.floor(remainingInputTokens * fraction), fits }
}
