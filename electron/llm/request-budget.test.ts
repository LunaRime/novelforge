import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AnthropicProvider } from './anthropic-provider'
import { GeminiProvider } from './gemini-provider'
import { OpenAIProvider } from './openai-provider'
import type { ResolvedModelProfile } from './provider.interface'
import { proxyFetch } from '../net/proxy-fetch'
import { fetchWithTimeout } from '../net/fetch-with-timeout'
import { t } from '../../src/shared/locale'
import { rememberModelListing } from './request-budget'

vi.mock('../net/proxy-fetch', () => ({ proxyFetch: vi.fn() }))
vi.mock('../net/fetch-with-timeout', () => ({ fetchWithTimeout: vi.fn() }))
vi.mock('../utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cases = [
  {
    protocol: 'openai', provider: new OpenAIProvider(),
    input: { messages: [
      { role: 'system', content: '规则' }, { role: 'system', content: '补充' }, { role: 'user', content: '引号"和🙂' },
    ] },
    response: { choices: [{ message: { content: '结果' } }] },
    usageResponse: (input: number) => ({ usage: { prompt_tokens: input, completion_tokens: 5, total_tokens: input + 5,
      prompt_tokens_details: { cached_tokens: 20 } } }),
    streamResponse: (input: number) => [
      { choices: [{ delta: { content: '结果' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: input, completion_tokens: 5, total_tokens: input + 5,
        prompt_tokens_details: { cached_tokens: 20 } } },
    ],
  },
  {
    protocol: 'anthropic', provider: new AnthropicProvider(),
    input: { messages: [{ role: 'user', content: '引号"和🙂' }], system: '规则\n\n补充' },
    response: { content: [{ type: 'text', text: '结果' }] },
    usageResponse: (input: number) => ({ usage: { input_tokens: input - 30, cache_read_input_tokens: 20,
      cache_creation_input_tokens: 10, output_tokens: 5 } }),
    streamResponse: (input: number) => [
      { type: 'message_start', message: { usage: { input_tokens: input - 30, cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '结果' } },
      { type: 'message_delta', usage: { input_tokens: null, cache_read_input_tokens: null,
        cache_creation_input_tokens: null, output_tokens: 5 } },
      { type: 'message_stop' },
    ],
  },
  {
    protocol: 'gemini', provider: new GeminiProvider(),
    input: { contents: [{ role: 'user', parts: [{ text: '引号"和🙂' }] }], systemInstruction: { parts: [{ text: '规则\n\n补充' }] } },
    response: { candidates: [{ content: { parts: [{ text: '结果' }] } }] },
    usageResponse: (input: number) => ({ usageMetadata: { promptTokenCount: input, cachedContentTokenCount: 20,
      candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: input + 5 } }),
    streamResponse: (input: number) => [
      { candidates: [{ content: { parts: [{ text: '结果' }] } }],
        usageMetadata: { promptTokenCount: input, cachedContentTokenCount: 20 } },
      { usageMetadata: { candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: input + 5 } },
    ],
  },
] as const

const messages = [
  { role: 'system', content: '规则' },
  { role: 'system', content: '补充' },
  { role: 'user', content: '引号"和🙂' },
]

describe.each(cases)('$protocol 发送前请求预算', ({ protocol, provider, input, response, usageResponse, streamResponse }) => {
  const model: ResolvedModelProfile = {
    id: 'test', name: 'test', modelName: 'test', provider: 'custom', protocol,
    baseUrl: 'https://example.test', apiKey: 'fixture', maxTokens: 4096, contextWindow: 8192, purposes: ['generation'],
  }
  const options = { temperature: 0.2, maxTokens: 200 }
  const inputBytes = Buffer.byteLength(JSON.stringify(input))
  const stream = () => ({
    ...options, signal: new AbortController().signal, onChunk: vi.fn(), onDone: vi.fn(), onError: vi.fn(),
  })

  beforeEach(() => {
    vi.mocked(proxyFetch).mockReset().mockImplementation(async () => Response.json(response))
  })

  it('计算真正发送的消息封套，只发送预算内的完整内容', async () => {
    expect(await provider.generate({ ...model, maxInputTokens: inputBytes }, messages, options))
      .toMatchObject({ success: true, content: '结果' })
    const body = JSON.parse(String(vi.mocked(proxyFetch).mock.lastCall?.[1]?.body))
    expect(body).toMatchObject(input)
    expect(protocol === 'gemini' ? body.generationConfig.maxOutputTokens : body.max_tokens).toBe(200)
    expect(vi.mocked(proxyFetch)).toHaveBeenCalledOnce()
  })

  it('流式和非流式输入超限都走同一错误且不发 HTTP', async () => {
    const limited = { ...model, maxInputTokens: inputBytes - 1 }
    expect(await provider.generate(limited, messages, options)).toMatchObject({
      success: false, code: 'context_budget_exceeded', error: t('error.llmContextBudgetExceeded'),
    })
    const callbacks = stream()
    await provider.generateStream(limited, messages, callbacks)
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(t('error.llmContextBudgetExceeded'), 'context_budget_exceeded')
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(proxyFetch).not.toHaveBeenCalled()
  })

  it('为未显式指定输出额度的请求按剩余总窗口收紧默认输出', async () => {
    const contextWindow = 2048
    expect(await provider.generate({ ...model, contextWindow }, messages, {
      ...options, maxTokens: 4096, allowOutputReduction: true,
    })).toMatchObject({ success: true })
    const body = JSON.parse(String(vi.mocked(proxyFetch).mock.lastCall?.[1]?.body))
    expect(protocol === 'gemini' ? body.generationConfig.maxOutputTokens : body.max_tokens)
      .toBe(contextWindow - 512 - inputBytes)
  })

  it('显式输出预留遇到较小模型上限或总窗口时拒绝发送', async () => {
    expect(await provider.generate({ ...model, maxTokens: 199 }, messages, options))
      .toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(await provider.generate({ ...model, contextWindow: 600 }, messages, options))
      .toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(proxyFetch).not.toHaveBeenCalled()
  })

  it('用实发输入校准同一端点，缓存命中仍算入上下文，切端点或凭据独立计量', async () => {
    const promptTokens = inputBytes + 10
    const limited = { ...model, modelName: 'usage-calibration', maxInputTokens: inputBytes }
    vi.mocked(proxyFetch).mockImplementation(async () => Response.json({ ...response, ...usageResponse(promptTokens) }))
    const sent = await provider.generate(limited, messages, options)
    expect(await provider.generate(limited, messages, options)).toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(sent).toMatchObject({ success: true, usage: { promptTokens, cachedTokens: 20, completionTokens: 5 } })
    expect(proxyFetch).toHaveBeenCalledOnce()
    expect(await provider.generate({ ...limited, baseUrl: 'https://other.example.test' }, messages, options)).toMatchObject({ success: true })
    expect(await provider.generate({ ...limited, apiKey: 'other-fixture' }, messages, options)).toMatchObject({ success: true })
  })

  it('跨流式分帧保留实际用量，并应用于下一次请求', async () => {
    const promptTokens = inputBytes + 10
    const limited = { ...model, modelName: 'stream-usage-calibration', maxInputTokens: inputBytes }
    if (protocol === 'openai') limited.baseUrl = 'https://api.openai.com/v1'
    const events = streamResponse(promptTokens).map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(events))
    const callbacks = stream()
    await provider.generateStream(limited, messages, callbacks)
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(callbacks.onDone).toHaveBeenCalledExactlyOnceWith('结果', {
      promptTokens, cachedTokens: 20, completionTokens: 5, totalTokens: promptTokens + 5,
    })
    if (protocol === 'openai') {
      expect(JSON.parse(String(vi.mocked(proxyFetch).mock.lastCall?.[1]?.body)).stream_options).toEqual({ include_usage: true })
    }
    expect(await provider.generate(limited, messages, options)).toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(proxyFetch).toHaveBeenCalledOnce()
  })

  it('目录声明的输入和输出限制用于对应端点，生效后仍可按配置进一步收紧', async () => {
    const selected = { ...model, modelName: 'verified-capacity', baseUrl: 'https://caps.example.test' }
    const fields = { max_input_tokens: inputBytes - 1, max_output_tokens: 180 }
    const listing = protocol === 'gemini' ? { models: [{ name: 'models/verified-capacity', ...fields }] }
      : { data: [{ id: 'verified-capacity', ...fields }] }
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(listing))
    await provider.listModels(selected)
    expect(await provider.generate(selected, messages, { ...options, maxTokens: 100 }))
      .toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(await provider.generate(selected, [], { ...options, maxTokens: 181 }))
      .toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(await provider.generate({ ...selected, maxInputTokens: 1 }, [], { ...options, maxTokens: 100 }))
      .toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(proxyFetch).not.toHaveBeenCalled()
    expect(await provider.generate(selected, [], { ...options, maxTokens: 181, allowOutputReduction: true }))
      .toMatchObject({ success: true })
    const body = JSON.parse(String(vi.mocked(proxyFetch).mock.lastCall?.[1]?.body))
    expect(protocol === 'gemini' ? body.generationConfig.maxOutputTokens : body.max_tokens).toBe(180)
    expect(await provider.generate({ ...selected, apiKey: 'another-key' }, messages, options)).toMatchObject({ success: true })
  })

  it('查询其他目录或刷新时缺少限值，不会撤销已知的端点硬限制', async () => {
    const selected = { ...model, baseUrl: 'https://retained-caps.example.test' }
    rememberModelListing(selected, [{ id: selected.modelName, maxInputTokens: inputBytes - 1 }])
    expect(await provider.generate(selected, messages, options)).toMatchObject({ success: false, code: 'context_budget_exceeded' })
    for (let index = 0; index < 17; index++) {
      rememberModelListing({ ...selected, baseUrl: `https://other-${index}.example.test` }, [{ id: 'm', maxTokens: 4096 }])
    }
    expect(await provider.generate(selected, messages, options)).toMatchObject({ success: false, code: 'context_budget_exceeded' })
    rememberModelListing(selected, [{ id: selected.modelName, maxTokens: 300 }])
    expect(await provider.generate(selected, messages, options)).toMatchObject({ success: false, code: 'context_budget_exceeded' })
    expect(proxyFetch).not.toHaveBeenCalled()
  })
})
