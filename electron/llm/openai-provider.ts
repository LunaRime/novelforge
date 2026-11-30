import { ILLMProvider, LLMGenerateOptions, LLMResponse, LLMStreamOptions, ResolvedModelProfile } from './provider.interface'
import type { LLMModelCandidate, LLMToolCall } from '../../src/shared/ipc-channels'
import { readListingJson, toCandidates } from './model-listing'
import { withRetry, withStreamRetry } from './retry-handler'
import { buildOpenAIUrl } from './url-utils'
import { safeErrorMessage } from '../utils/error-utils'
import { t } from '../../src/shared/locale'
import { proxyFetch } from '../net/proxy-fetch'
import { fetchWithTimeout } from '../net/fetch-with-timeout'
import { createStreamAdapter } from './stream-adapter'
import type { InternalStreamEvent } from '../../src/shared/llm-stream-events'
import type { LLMUsage } from './provider.interface'
import { LLMNativeInputError, providerRequestInput, type ProviderInputMessage } from '../../src/shared/llm-native-input'
import { LLMRequestBudgetError } from '../../src/shared/llm-request-budget'
import { assertNativeToolCalls, nativeToolCallXml, readNativeToolCall } from '../../src/shared/llm-native-response'
import { rememberModelListing, serializeBudgetedTextRequest, type BudgetedTextRequest } from './request-budget'

/** 带 HTTP 状态码的错误对象，用于重试判断 */
class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

function serializeChatRequest(model: ResolvedModelProfile, messages: ProviderInputMessage[], opts: LLMGenerateOptions, stream: boolean, url: string) {
  const { input, imageTokenAdjustment } = providerRequestInput('openai', messages, opts.tools, model.inputTypes?.includes('image'))
  return serializeBudgetedTextRequest(model, opts, input, maxTokens => ({
    model: model.modelName,
    max_tokens: maxTokens,
    stream,
    // 官方端点需显式请求流式用量。兼容端点沿用原协议参数，仍读取实际返回的用量。
    ...(stream && new URL(url).origin === 'https://api.openai.com' ? { stream_options: { include_usage: true } } : {}),
    // DeepSeek 思考模式下温度无效，继续沿用厂商原有参数分支。
    ...(opts.thinking ? { thinking: { type: 'enabled' } } : { temperature: opts.temperature }),
    response_format: opts.responseFormat,
  }), imageTokenAdjustment)
}

export class OpenAIProvider implements ILLMProvider {
  async generate(model: ResolvedModelProfile, messages: ProviderInputMessage[], opts: LLMGenerateOptions): Promise<LLMResponse> {
    let request: BudgetedTextRequest | undefined
    return withRetry(async () => {
      const url = buildOpenAIUrl(model.baseUrl, 'chat')
      const prepared = request ??= await serializeChatRequest(model, messages, opts, false, url)
      const res = await proxyFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${model.apiKey}`,
        },
        body: prepared.body,
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        // text 为服务端原始响应（可能含 $）→ 箭头函数 replacer 防 $& 语义
        const errorMsg = t('error.apiCallFailed').replace('{status}', String(res.status)).replace('{err}', () => text)
        // 抛出 HttpError 供 withRetry 判断是否可重试
        if (res.status === 429 || res.status === 503 || res.status >= 500) {
          throw new HttpError(res.status, errorMsg)
        }
        // 4xx（除 429）不重试，直接返回错误
        return { success: false, content: '', error: errorMsg }
      }

      const data = await res.json() as {
        choices: Array<{ finish_reason?: string; message: { content: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>
        usage?: {
          prompt_tokens: number; completion_tokens: number; total_tokens: number
          // OpenAI: prompt_tokens_details.cached_tokens / DeepSeek: prompt_cache_hit_tokens
          prompt_cache_hit_tokens?: number
          prompt_tokens_details?: { cached_tokens?: number }
        }
      }

      const message = data.choices?.[0]?.message
      const toolCalls: LLMToolCall[] = []
      if (message?.tool_calls?.length && !['tool_calls', 'tool_use', 'stop'].includes(data.choices[0].finish_reason ?? '')) throw new LLMNativeInputError()
      for (const item of message?.tool_calls ?? []) {
        const call = readNativeToolCall(item.id, item.function?.name, item.function?.arguments)
        if (!call) throw new LLMNativeInputError()
        toolCalls.push(call)
      }
      assertNativeToolCalls(toolCalls, opts.tools)
      let finalContent = message?.content ?? ''
      finalContent = finalContent.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim()

      const usage = data.usage ? {
        promptTokens: data.usage.prompt_tokens,
        completionTokens: data.usage.completion_tokens,
        totalTokens: data.usage.total_tokens,
        cachedTokens: data.usage.prompt_cache_hit_tokens ?? data.usage.prompt_tokens_details?.cached_tokens ?? 0,
      } : undefined
      prepared.observeUsage(usage)
      if (!finalContent && !toolCalls.length) return { success: false, content: '', error: t('error.llmEmptyResponse') }
      return { success: true, content: finalContent, usage, ...(toolCalls.length ? { toolCalls } : {}) }
    }).catch((error) => {
      if (error instanceof LLMRequestBudgetError || error instanceof LLMNativeInputError) return { success: false, content: '', error: error.message, code: error.code }
      // withRetry 耗尽重试后返回友好的错误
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
    // 已输出内容标记：中途断流（网络错误）不得重试——重试会重复推送已输出前缀
    let emittedAny = false
    let request: BudgetedTextRequest | undefined
    await withStreamRetry(async () => {
      const url = buildOpenAIUrl(model.baseUrl, 'chat')
      const prepared = request ??= await serializeChatRequest(model, messages, opts, true, url)
      const res = await proxyFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${model.apiKey}`,
        },
        body: prepared.body,
        signal: opts.signal,
        ...(opts.singleAttempt ? { redirect: 'error' } : {}),
      })

      if (!res.ok) {
        const text = await res.text()
        // text 为服务端原始响应（可能含 $）→ 箭头函数 replacer 防 $& 语义
        const errorMsg = t('error.apiCallFailed').replace('{status}', String(res.status)).replace('{err}', () => text)
        // 可重试的 HTTP 状态码 → 抛出以便 withStreamRetry 处理
        if (res.status === 429 || res.status === 503 || res.status >= 500) {
          throw new HttpError(res.status, errorMsg)
        }
        // 不可重试的错误（4xx 如 401/403）→ 直接报错
        opts.onError(errorMsg)
        return
      }

      const reader = res.body?.getReader()
      if (!reader) {
        opts.onError(t('error.streamReadFailed'))
        return
      }

      const decoder = new TextDecoder()
      let fullText = ''
      let isThinking = false
      let lastUsage: LLMUsage | undefined
      const toolCalls: LLMToolCall[] = []
      const adapter = createStreamAdapter('openai', model.modelName)
      if (!adapter) {
        opts.onError(t('error.streamReadFailed'))
        return
      }

      const consumeEvents = (events: InternalStreamEvent[]): boolean => {
        for (const event of events) {
          if (event.type === 'error') {
            opts.onError(event.message)
            return false
          }
          if (event.type === 'finish') {
            if (event.usage) lastUsage = event.usage
            continue
          }
          if (event.type === 'reasoning_delta') {
            let emit = ''
            if (!isThinking) {
              isThinking = true
              emit += '<think>'
            }
            emit += event.delta
            emittedAny = true
            opts.onChunk(emit)
            continue
          }
          if (event.type === 'text_delta') {
            let emit = ''
            if (isThinking) {
              isThinking = false
              emit += '</think>'
            }
            emit += event.delta
            fullText += event.delta
            emittedAny = true
            opts.onChunk(emit)
            continue
          }
          if (event.type === 'tool_call_complete') {
            const call = readNativeToolCall(event.id, event.name, event.args)
            if (!call) throw new LLMNativeInputError()
            toolCalls.push(call)
            if (opts.tools?.length) continue
            if (isThinking) {
              isThinking = false
              opts.onChunk('</think>')
            }
            const xml = nativeToolCallXml(call.name, call.arguments)!
            fullText += xml
            emittedAny = true
            opts.onChunk(xml)
          }
        }
        return true
      }

      let reading = true
      while (reading) {
        const { done, value } = await reader.read()
        if (done) { reading = false; break }
        if (!consumeEvents(adapter.push(decoder.decode(value, { stream: true })))) return
      }
      if (!consumeEvents(adapter.flush())) return
      prepared.observeUsage(lastUsage)

      if (isThinking) {
        const closeTag = '</think>'
        opts.onChunk(closeTag)
      }

      const cleanText = fullText.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim()
      assertNativeToolCalls(toolCalls, opts.tools)
      if (!cleanText && !toolCalls.length) { opts.onError(t('error.llmEmptyResponse')); return }
      if (opts.tools?.length && toolCalls.length) opts.onDone(cleanText, lastUsage, toolCalls)
      else opts.onDone(cleanText, lastUsage)
    }, { canRetry: () => !emittedAny, maxRetries: opts.singleAttempt ? 0 : undefined }).catch((error) => {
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
   * 列出可用模型（`GET {baseUrl}/v1/models`，OpenAI 兼容协议的标准端点）。
   *
   * ⚠️ 不套 `withRetry`：这是用户点出来的交互式调用，失败应**立刻**给出可操作提示
   * （「该服务未提供模型列表，请手工填写模型 ID」），而不是让用户对着转圈等三次重试。
   */
  async listModels(credentials: { baseUrl: string; apiKey: string }): Promise<LLMModelCandidate[]> {
    const url = buildOpenAIUrl(credentials.baseUrl, 'models')
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${credentials.apiKey}` },
    })
    if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`)

    // 读取带上限（v3 §5）：地址是用户填的，配错的网关可以回一份巨大响应体
    const data = (await readListingJson(res)) as { data?: Array<Record<string, unknown>> }
    // 容量字段多拼写解析（context_length / max_tokens 等）——对齐 dsh readListing
    const models = toCandidates(data.data ?? [], (e) => (typeof e.id === 'string' ? e.id : undefined))
    return rememberModelListing({ ...credentials, protocol: 'openai' }, models)
  }
}
