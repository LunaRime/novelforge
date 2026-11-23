import { createHash } from 'node:crypto'
import { LLMRequestBudgetError, planTextRequestOutput } from '../../src/shared/llm-request-budget'
import { t } from '../../src/shared/locale'
import type { LLMGenerateOptions, LLMUsage, ResolvedModelProfile } from './provider.interface'

const MAX_CALIBRATION_ENDPOINTS = 128
const CALIBRATION_TTL_MS = 30 * 60 * 1000
const calibration = new Map<string, { extraTokens: number; expiresAt: number }>()

export interface BudgetedTextRequest {
  body: string
  observeUsage(usage?: LLMUsage): void
}

/** 校验已经过协议转换的完整文本输入，然后复用该 JSON 生成实际 HTTP 请求体。 */
export function serializeBudgetedTextRequest(
  model: ResolvedModelProfile,
  options: Pick<LLMGenerateOptions, 'maxTokens' | 'allowOutputReduction'>,
  input: object,
  parameters: (maxTokens: number) => object,
): BudgetedTextRequest {
  const serializedInput = JSON.stringify(input)
  const inputBytes = Buffer.byteLength(serializedInput)
  // 同名模型经不同协议、端点或凭据路由时，各自记账。只在内存保留哈希和计数。
  const key = createHash('sha256').update(JSON.stringify([
    model.protocol, model.baseUrl.replace(/\/+$/, ''), model.modelName, model.apiKey,
  ])).digest('hex')
  const sample = calibration.get(key)
  const extraTokens = sample && sample.expiresAt > Date.now() ? sample.extraTokens : 0
  const outputTokens = planTextRequestOutput(
    model, inputBytes + extraTokens, options.maxTokens, options.allowOutputReduction === true,
  )
  if (outputTokens === undefined) {
    throw new LLMRequestBudgetError(t('error.llmContextBudgetExceeded'))
  }

  // 输入与生成参数各自只有顶层 JSON 对象，且字段互斥。只拼接对象内容，避免再次扫描长文本。
  const serializedParameters = JSON.stringify(parameters(outputTokens))
  return {
    body: `${serializedInput.slice(0, -1)},${serializedParameters.slice(1)}`,
    observeUsage(usage) {
      const promptTokens = usage?.promptTokens
      if (promptTokens === undefined || !Number.isSafeInteger(promptTokens) || promptTokens <= inputBytes) return
      const previous = calibration.get(key)
      const now = Date.now()
      const undercount = promptTokens - inputBytes
      // 只补足实测低估。缓存命中仍计入上下文，估算安全余量继续生效。
      if (previous && previous.expiresAt > now && previous.extraTokens > undercount) return
      calibration.delete(key)
      calibration.set(key, { extraTokens: undercount, expiresAt: now + CALIBRATION_TTL_MS })
      if (calibration.size > MAX_CALIBRATION_ENDPOINTS) calibration.delete(calibration.keys().next().value!)
    },
  }
}
