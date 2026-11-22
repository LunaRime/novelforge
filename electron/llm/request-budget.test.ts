import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AnthropicProvider } from './anthropic-provider'
import { GeminiProvider } from './gemini-provider'
import { OpenAIProvider } from './openai-provider'
import type { ResolvedModelProfile } from './provider.interface'
import { proxyFetch } from '../net/proxy-fetch'
import { t } from '../../src/shared/locale'

vi.mock('../net/proxy-fetch', () => ({ proxyFetch: vi.fn() }))
vi.mock('../utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cases = [
  {
    protocol: 'openai', provider: new OpenAIProvider(),
    input: { messages: [
      { role: 'system', content: '规则' }, { role: 'system', content: '补充' }, { role: 'user', content: '引号"和🙂' },
    ] },
    response: { choices: [{ message: { content: '结果' } }] },
  },
  {
    protocol: 'anthropic', provider: new AnthropicProvider(),
    input: { messages: [{ role: 'user', content: '引号"和🙂' }], system: '规则\n\n补充' },
    response: { content: [{ type: 'text', text: '结果' }] },
  },
  {
    protocol: 'gemini', provider: new GeminiProvider(),
    input: { contents: [{ role: 'user', parts: [{ text: '引号"和🙂' }] }], systemInstruction: { parts: [{ text: '规则\n\n补充' }] } },
    response: { candidates: [{ content: { parts: [{ text: '结果' }] } }] },
  },
] as const

const messages = [
  { role: 'system', content: '规则' },
  { role: 'system', content: '补充' },
  { role: 'user', content: '引号"和🙂' },
]

describe.each(cases)('$protocol 发送前请求预算', ({ protocol, provider, input, response }) => {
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
})
