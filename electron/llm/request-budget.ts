import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LLMRequestBudgetError, planTextRequestOutput, type VerifiedModelRequestLimits } from '../../src/shared/llm-request-budget'
import type { LLMModelCandidate } from '../../src/shared/ipc-channels'
import { t } from '../../src/shared/locale'
import { readJsonFile, writeJsonFile } from '../utils/config-utils'
import { logger } from '../utils/logger'
import { createCredentialCacheFingerprint } from '../credentials/cache-fingerprint'
import type { LLMGenerateOptions, LLMUsage, ResolvedModelProfile } from './provider.interface'

const MAX_CALIBRATION_ENDPOINTS = 128
const CALIBRATION_TTL_MS = 30 * 60 * 1000
const calibration = new Map<string, { extraTokens: number; expiresAt: number }>()
type Endpoint = Pick<ResolvedModelProfile, 'protocol' | 'baseUrl' | 'apiKey'>
const knownLimits = new Map<string, VerifiedModelRequestLimits>()
const capacityFields = ['contextWindow', 'maxInputTokens', 'maxOutputTokens'] as const
let catalogDirectory: string | undefined
let fingerprintCredential = createCredentialCacheFingerprint()

/** 启动时绑定配置目录。按实际协议、端点、凭据和模型懒读取已核验限值。 */
export function configureModelListingLimits(directory: string): void {
  try {
    const salt = readOrCreateCredentialSalt(directory)
    fingerprintCredential = createCredentialCacheFingerprint(salt)
    catalogDirectory = directory
  } catch {
    // 无法确认稳定盐时，保持进程内预算校验，避免发布下次无法匹配的磁盘快照。
    logger.warn('LLM', '模型目录限值缓存的凭据盐不可用')
  }
}

function readOrCreateCredentialSalt(directory: string): Buffer {
  const path = join(directory, 'credential-salt')
  try {
    const salt = readFileSync(path)
    if (salt.length !== 32) throw new Error('模型目录凭据盐长度无效')
    return salt
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  mkdirSync(directory, { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true })
    // 同一目录并行启动时，只发布完整盐，后到的进程沿用先到进程的结果。
    try { linkSync(temporary, path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  } finally {
    rmSync(temporary, { force: true })
  }

  return readOrCreateCredentialSalt(directory)
}

function limitPath(key: string, field: typeof capacityFields[number]): string | undefined {
  return catalogDirectory && join(catalogDirectory, `${key}.${field}.json`)
}

function readLimit(path: string): number | undefined {
  const stored = readJsonFile<unknown>(path, undefined)
  if (typeof stored === 'number' && Number.isSafeInteger(stored) && stored > 0) return stored
}

async function catalogKey(endpoint: Endpoint, model: string): Promise<string> {
  const route = createHash('sha256').update(JSON.stringify([endpoint.protocol, endpoint.baseUrl.replace(/\/+$/, ''), model])).digest('hex')
  return `${await fingerprintCredential(endpoint.apiKey)}-${route}`
}

function catalogLimits(key: string): VerifiedModelRequestLimits | undefined {
  const existing = knownLimits.get(key)
  if (!catalogDirectory) return existing
  const restored: VerifiedModelRequestLimits = {}
  for (const field of capacityFields) {
    const value = readLimit(join(catalogDirectory, `${key}.${field}.json`))
    if (value !== undefined) restored[field] = value
  }
  const limits = { ...restored, ...existing }
  return Object.keys(limits).length ? limits : undefined
}

/** 保存现有模型发现入口返回的限制。换地址或凭据时重新匹配，生成路径无需额外探测。 */
export async function rememberModelListing(endpoint: Endpoint, models: LLMModelCandidate[]): Promise<LLMModelCandidate[]> {
  // 查询别的目录或新响应省略某个字段时，继续执行已核验的限值。
  for (const { id, contextWindow, maxInputTokens, maxTokens } of models) {
    if (contextWindow === undefined && maxInputTokens === undefined && maxTokens === undefined) continue
    const key = await catalogKey(endpoint, id)
    const pending = knownLimits.get(key) ?? {}
    const discovered = { contextWindow, maxInputTokens, maxOutputTokens: maxTokens }
    for (const field of capacityFields) {
      const value = discovered[field]
      if (value === undefined) continue
      pending[field] = value
      const path = limitPath(key, field)
      // 每个模型的各个限值独立原子写入，多个主进程同时刷新时不会覆盖未返回的字段。
      if (path) {
        try {
          if (readLimit(path) !== value) writeJsonFile(path, value)
          delete pending[field]
        }
        catch { logger.warn('LLM', '模型目录限值暂未能落盘') }
      }
    }
    if (Object.keys(pending).length) knownLimits.set(key, pending)
    else knownLimits.delete(key)
  }
  return models
}

export async function modelListingLimits(model: Pick<ResolvedModelProfile, 'protocol' | 'baseUrl' | 'modelName'>, resolveKey: () => string) {
  if (!knownLimits.size && !catalogDirectory) return undefined
  const limits = catalogLimits(await catalogKey({ ...model, apiKey: resolveKey() }, model.modelName))
  return limits ? { ...limits } : undefined
}

export interface BudgetedTextRequest {
  body: string
  observeUsage(usage?: LLMUsage): void
}

/** 校验协议转换后的完整输入，并将同一份 JSON 用于实际 HTTP 请求。 */
export async function serializeBudgetedTextRequest(
  model: ResolvedModelProfile,
  options: Pick<LLMGenerateOptions, 'maxTokens' | 'allowOutputReduction' | 'maxSerializedInputTokens'>,
  input: object,
  parameters: (maxTokens: number) => object,
  imageTokenAdjustment = 0,
): Promise<BudgetedTextRequest> {
  const serializedInput = JSON.stringify(input)
  const inputEstimate = Buffer.byteLength(serializedInput) + imageTokenAdjustment
  // 同名模型经不同协议、端点或凭据路由时，各自记账。用量校准样本只留在内存。
  const key = await catalogKey(model, model.modelName)
  const sample = calibration.get(key)
  const extraTokens = sample && sample.expiresAt > Date.now() ? sample.extraTokens : 0
  if (options.maxSerializedInputTokens !== undefined && inputEstimate + extraTokens > options.maxSerializedInputTokens) {
    throw new LLMRequestBudgetError(t('error.llmContextBudgetExceeded'))
  }
  const outputTokens = planTextRequestOutput(
    model, inputEstimate + extraTokens, options.maxTokens, options.allowOutputReduction === true,
    // 终检读取主进程的当前能力，忽略配置文件里附带的渲染进程历史快照。
    catalogLimits(key) ?? {},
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
      if (promptTokens === undefined || !Number.isSafeInteger(promptTokens) || promptTokens <= inputEstimate) return
      const previous = calibration.get(key)
      const now = Date.now()
      const undercount = promptTokens - inputEstimate
      // 只补足实测低估。缓存命中仍计入上下文，估算安全余量继续生效。
      if (previous && previous.expiresAt > now && previous.extraTokens > undercount) return
      calibration.delete(key)
      calibration.set(key, { extraTokens: undercount, expiresAt: now + CALIBRATION_TTL_MS })
      if (calibration.size > MAX_CALIBRATION_ENDPOINTS) calibration.delete(calibration.keys().next().value!)
    },
  }
}
