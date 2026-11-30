import { ILLMProvider, LLMGenerateOptions, LLMResponse, LLMStreamOptions, LLMUsage, ResolvedModelProfile } from './provider.interface'
import type { LLMModelCandidate, LLMToolCall } from '../../src/shared/ipc-channels'
import { randomUUID } from 'node:crypto'
import { readListingJson, toCandidates } from './model-listing'
import { withRetry, withStreamRetry } from './retry-handler'
import { logger } from '../utils/logger'
import { safeErrorMessage } from '../utils/error-utils'
import { t } from '../../src/shared/locale'
import { proxyFetch } from '../net/proxy-fetch'
import { fetchWithTimeout } from '../net/fetch-with-timeout'
import { LLMNativeInputError, providerRequestInput, type ProviderInputMessage } from '../../src/shared/llm-native-input'
import { LLMRequestBudgetError } from '../../src/shared/llm-request-budget'
import { assertNativeToolCalls, readNativeToolCall } from '../../src/shared/llm-native-response'
import { rememberModelListing, serializeBudgetedTextRequest, type BudgetedTextRequest } from './request-budget'

export { toGeminiContents } from '../../src/shared/llm-text-input'

type GeminiPart = { text?: string; thought?: boolean; thoughtSignature?: string;
  functionCall?: { id?: string; name?: string; args?: unknown } }

function readGeminiCall(part: GeminiPart): LLMToolCall {
  const call = readNativeToolCall(part.functionCall?.id ?? randomUUID(), part.functionCall?.name,
    part.functionCall?.args ?? {}, part.thoughtSignature)
  if (!call) throw new LLMNativeInputError()
  return call
}

interface GeminiUsage {
  promptTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  toolUsePromptTokenCount?: number
  totalTokenCount?: number
  cachedContentTokenCount?: number
}

function toUsage(usage?: GeminiUsage): LLMUsage | undefined {
  if (!usage) return undefined
  // promptTokenCount 已包含缓存输入。思考 token 计入本轮输出用量。
  const promptTokens = usage.promptTokenCount ?? 0
  const completionTokens = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0)
  return { promptTokens, completionTokens, cachedTokens: usage.cachedContentTokenCount ?? 0,
    totalTokens: usage.totalTokenCount ?? promptTokens + completionTokens + (usage.toolUsePromptTokenCount ?? 0) }
}

/** 带 HTTP 状态码的错误对象，用于重试判断 */
class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

function serializeGeminiRequest(model: ResolvedModelProfile, messages: ProviderInputMessage[], opts: LLMGenerateOptions) {
  const { input, imageTokenAdjustment } = providerRequestInput('gemini', messages, opts.tools, model.inputTypes?.includes('image'))
  return serializeBudgetedTextRequest(model, opts, input, maxTokens => ({
    generationConfig: {
      // 思考模式沿用厂商参数映射，在该模式下省略温度。
      ...(opts.thinking ? { thinkingConfig: { includeThoughts: true } } : { temperature: opts.temperature }),
      maxOutputTokens: maxTokens,
      ...(opts.responseFormat?.type === 'json_object' ? { responseMimeType: 'application/json' } : {}),
    },
  }), imageTokenAdjustment)
}

export class GeminiProvider implements ILLMProvider {

  async generate(model: ResolvedModelProfile, messages: ProviderInputMessage[], opts: LLMGenerateOptions): Promise<LLMResponse> {
    let request: BudgetedTextRequest | undefined
    return withRetry(async () => {
      const baseUrl = model.baseUrl.replace(/\/$/, '')
      const url = `${baseUrl}/v1beta/models/${model.modelName}:generateContent`

      const prepared = request ??= await serializeGeminiRequest(model, messages, opts)
      const res = await proxyFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': model.apiKey,
        },
        body: prepared.body,
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        // text 为服务端原始响应（可能含 $）→ 箭头函数 replacer 防 $& 语义
        const errorMsg = t('error.geminiApiCallFailed').replace('{status}', String(res.status)).replace('{err}', () => text)
        if (res.status === 429 || res.status === 503 || res.status >= 500) {
          throw new HttpError(res.status, errorMsg)
        }
        return { success: false, content: '', error: errorMsg }
      }

      const data = await res.json() as {
        candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>
        usageMetadata?: GeminiUsage
      }

      const parts = data.candidates?.[0]?.content?.parts ?? []
      const text = parts.filter(part => !part.thought).map(part => part.text ?? '').join('')
      const toolCalls = parts.filter(part => part.functionCall).map(readGeminiCall)
      if (toolCalls.length && data.candidates?.[0]?.finishReason !== 'STOP') throw new LLMNativeInputError()
      assertNativeToolCalls(toolCalls, opts.tools)
      const usage = toUsage(data.usageMetadata)
      prepared.observeUsage(usage)

      if (!text.trim() && !toolCalls.length) return { success: false, content: '', error: t('error.llmEmptyResponse') }
      return { success: true, content: text, usage, ...(toolCalls.length ? { toolCalls } : {}) }
    }).catch((error) => {
      if (error instanceof LLMRequestBudgetError || error instanceof LLMNativeInputError) return { success: false, content: '', error: error.message, code: error.code }
      if (error instanceof HttpError) {
        let errorMsg = error.message
        if (error.status === 429) {
          errorMsg = t('error.rateLimitExhausted')
        } else if (error.status === 503) {
          errorMsg = t('error.serviceUnavailableExhausted')
        } else if (error.status >= 500) {
          errorMsg = t('error.serverErrorExhausted').replace('{status}', String(error.status))
        }
        return { success: false, content: '', error: errorMsg }
      }
      return { success: false, content: '', error: safeErrorMessage(error) }
    })
  }

  async generateStream(model: ResolvedModelProfile, messages: ProviderInputMessage[], opts: LLMStreamOptions): Promise<void> {
    let request: BudgetedTextRequest | undefined
    await withStreamRetry(async () => {
      const baseUrl = model.baseUrl.replace(/\/$/, '')
      const url = `${baseUrl}/v1beta/models/${model.modelName}:streamGenerateContent?alt=sse`

      const prepared = request ??= await serializeGeminiRequest(model, messages, opts)
      const res = await proxyFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': model.apiKey,
        },
        body: prepared.body,
        signal: opts.signal,
        ...(opts.singleAttempt ? { redirect: 'error' } : {}),
      })

      if (!res.ok) {
        const text = await res.text()
        // text 为服务端原始响应（可能含 $）→ 箭头函数 replacer 防 $& 语义
        const errorMsg = t('error.geminiApiCallFailed').replace('{status}', String(res.status)).replace('{err}', () => text)
        // 可重试的 HTTP 状态码 → 抛出以便 withStreamRetry 处理
        if (res.status === 429 || res.status === 503 || res.status >= 500) {
          throw new HttpError(res.status, errorMsg)
        }
        // 不可重试的错误 → 直接报错
        opts.onError(errorMsg)
        return
      }

      const reader = res.body?.getReader()
      if (!reader) {
        opts.onError(t('error.geminiStreamReadFailed'))
        return
      }

      const decoder = new TextDecoder()
      let fullText = ''
      let failedChunkCount = 0
      let buffer = '' // 跨 read 边界的行缓冲
      let usageMetadata: GeminiUsage | undefined
      const toolCalls: LLMToolCall[] = []
      let finishReason: string | undefined

      const hasMore = true
      while (hasMore) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const parts = buffer.split('\n')
        buffer = parts.pop() ?? ''
        const lines = parts.filter((l) => l.startsWith('data: '))

        for (const line of lines) {
          const json = line.slice(6).trim()
          if (!json) continue
          try {
            const parsed = JSON.parse(json) as {
              candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>
              usageMetadata?: GeminiUsage
            }
            const candidate = parsed.candidates?.[0]
            finishReason = candidate?.finishReason ?? finishReason
            for (const part of candidate?.content?.parts ?? []) {
              if (part.functionCall) toolCalls.push(readGeminiCall(part))
              if (!part.text) continue
              if (part.thought) opts.onChunk('<think>' + part.text + '</think>')
              else { fullText += part.text; opts.onChunk(part.text) }
            }
            if (parsed.usageMetadata) {
              usageMetadata = { ...usageMetadata, ...parsed.usageMetadata }
            }
          } catch (parseError) {
            if (parseError instanceof LLMNativeInputError) throw parseError
            failedChunkCount++
            logger.warn('LLM:Stream', t('log.llmStream.chunkParseFailed')
              .replace('{n}', String(failedChunkCount))
              .replace('{err}', String(parseError).slice(0, 100)))
            if (failedChunkCount > 10) {
              const msg = t('log.llmStream.aborted').replace('{n}', String(failedChunkCount))
              logger.error('LLM:Stream', msg)
              opts.onError(msg)
              return
            }
          }
        }
      }

      if (failedChunkCount > 0) {
        logger.warn('LLM:Stream', t('log.llmStream.chunkParseFailures').replace('{n}', String(failedChunkCount)))
      }
      const usage = toUsage(usageMetadata)
      prepared.observeUsage(usage)
      if (toolCalls.length && finishReason !== 'STOP') throw new LLMNativeInputError()
      assertNativeToolCalls(toolCalls, opts.tools)
      if (!fullText.trim() && !toolCalls.length) { opts.onError(t('error.llmEmptyResponse')); return }
      if (toolCalls.length) opts.onDone(fullText, usage, toolCalls)
      else opts.onDone(fullText, usage)
    }, { maxRetries: opts.singleAttempt ? 0 : undefined }).catch((error) => {
      // withStreamRetry 重试耗尽后的最终错误处理
      if (error instanceof LLMRequestBudgetError || error instanceof LLMNativeInputError) {
        opts.onError(error.message, error.code)
      } else if ((error as Error).name === 'AbortError') {
        opts.onError(t('error.generationCancelled'))
      } else if (error instanceof HttpError) {
        let errorMsg = error.message
        if (error.status === 429) {
          errorMsg = t('error.rateLimitExhausted')
        } else if (error.status === 503) {
          errorMsg = t('error.serviceUnavailableExhausted')
        } else if (error.status >= 500) {
          errorMsg = t('error.serverErrorExhausted').replace('{status}', String(error.status))
        }
        opts.onError(errorMsg)
      } else {
        opts.onError(safeErrorMessage(error))
      }
    })
  }

  /**
   * 列出可用模型（`GET {baseUrl}/v1beta/models`，Gemini 原生端点）。
   *
   * 返回名去掉 `models/` 前缀（API 给的是 `models/gemini-3.1-pro`，而 `modelName` 字段
   * 用的是不带前缀的形式 —— 见 generate 里拼 URL 的写法）。
   *
   * ⚠️ 不过滤能力：列表里既有 `generateContent` 也有 embedding/tts 模型，
   * 勾选清单交给用户决定（同一账户本来就可能既挂生成又挂向量模型）。
   * ⚠️ 不套 `withRetry`：交互式调用，失败要立刻给可操作提示。
   */
  async listModels(credentials: { baseUrl: string; apiKey: string }): Promise<LLMModelCandidate[]> {
    const baseUrl = credentials.baseUrl.replace(/\/$/, '')
    const res = await fetchWithTimeout(`${baseUrl}/v1beta/models`, {
      method: 'GET',
      headers: { 'x-goog-api-key': credentials.apiKey },
    })
    if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`)

    // 读取带上限（v3 §5）：地址是用户填的，配错的网关可以回一份巨大响应体
    const data = (await readListingJson(res)) as { models?: Array<Record<string, unknown>> }
    // Gemini 的规格字段：inputTokenLimit / outputTokenLimit（由 model-listing 的多拼写表覆盖）；
    // name 需剥 `models/` 前缀
    const models = toCandidates(
      data.models ?? [],
      (e) => (typeof e.name === 'string' ? e.name.replace(/^models\//, '') : undefined),
    )
    return rememberModelListing({ ...credentials, protocol: 'gemini' }, models)
  }
}
