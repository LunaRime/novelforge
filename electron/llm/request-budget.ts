import { createHash } from 'node:crypto'
import { LLMRequestBudgetError, planTextRequestOutput, type VerifiedModelRequestLimits } from '../../src/shared/llm-request-budget'
import type { LLMModelCandidate } from '../../src/shared/ipc-channels'
import { t } from '../../src/shared/locale'
import type { LLMGenerateOptions, LLMUsage, ResolvedModelProfile } from './provider.interface'

const MAX_CALIBRATION_ENDPOINTS = 128
const CALIBRATION_TTL_MS = 30 * 60 * 1000
const calibration = new Map<string, { extraTokens: number; expiresAt: number }>()
type Endpoint = Pick<ResolvedModelProfile, 'protocol' | 'baseUrl' | 'apiKey'>
const endpointCatalogs = new Map<string, Map<string, VerifiedModelRequestLimits>>()

function endpointKey(endpoint: Endpoint): string {
  return createHash('sha256').update(JSON.stringify([
    endpoint.protocol, endpoint.baseUrl.replace(/\/+$/, ''), endpoint.apiKey,
  ])).digest('hex')
}

/** 保存现有模型发现入口返回的限制。换地址或凭据时重新匹配，生成路径无需额外探测。 */
export function rememberModelListing(endpoint: Endpoint, models: LLMModelCandidate[]): LLMModelCandidate[] {
  const key = endpointKey(endpoint)
  const limits = endpointCatalogs.get(key) ?? new Map<string, VerifiedModelRequestLimits>()
  // 保留本进程已知硬限制。查询别的目录或新响应省略某个字段时，不能放宽已有预算。
  for (const { id, contextWindow, maxInputTokens, maxTokens } of models) {
    if (contextWindow === undefined && maxInputTokens === undefined && maxTokens === undefined) continue
    const previous = limits.get(id)
    limits.set(id, { contextWindow: contextWindow ?? previous?.contextWindow,
      maxInputTokens: maxInputTokens ?? previous?.maxInputTokens, maxOutputTokens: maxTokens ?? previous?.maxOutputTokens })
  }
  if (limits.size) endpointCatalogs.set(key, limits)
  return models
}

export function modelListingLimits(model: Pick<ResolvedModelProfile, 'protocol' | 'baseUrl' | 'modelName'>, resolveKey: () => string) {
  if (endpointCatalogs.size === 0) return undefined
  return endpointCatalogs.get(endpointKey({ ...model, apiKey: resolveKey() }))?.get(model.modelName)
}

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
  const endpoint = endpointKey(model)
  const key = JSON.stringify([endpoint, model.modelName])
  const sample = calibration.get(key)
  const extraTokens = sample && sample.expiresAt > Date.now() ? sample.extraTokens : 0
  const outputTokens = planTextRequestOutput(
    model, inputBytes + extraTokens, options.maxTokens, options.allowOutputReduction === true,
    // 终检读取主进程的当前能力，忽略配置文件里附带的渲染进程历史快照。
    endpointCatalogs.get(endpoint)?.get(model.modelName) ?? {},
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
