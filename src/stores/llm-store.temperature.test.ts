// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { invokeMock, onMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  onMock: vi.fn<(channel: string, listener: (value: unknown) => void) => () => void>(() => vi.fn()),
}))
vi.mock('../services/ipc-client', () => ({
  ipc: { invoke: invokeMock, isElectron: true, on: onMock },
}))
vi.mock('../services/render-logger', () => ({ renderLog: vi.fn() }))

import { useLLMStore } from './llm-store'
import { useThinkingStore } from './thinking-store'
import { requestStreamText } from '../services/llm/request-stream-text'

beforeEach(() => {
  invokeMock.mockReset()
  onMock.mockClear()
  invokeMock.mockResolvedValue({ success: true, content: '', fullText: '' })
  useLLMStore.setState({
    defaultModelId: 'm1',
    models: [{ id: 'm1', name: 'M1', modelName: 'm1', provider: 'openai', protocol: 'openai', baseUrl: '', maxTokens: 4096, contextWindow: 128000, purposes: ['generation'] }] as never,
  })
  useThinkingStore.setState({ level: 'max' })
})

describe('llm-store 全局温度注入', () => {
  it('未显式传温度时使用全局档位', async () => {
    await useLLMStore.getState().generate([{ role: 'user', content: 'hi' }])
    const call = invokeMock.mock.calls.find(c => c[0] === 'llm:generate')
    expect((call?.[1] as { temperature?: number }).temperature).toBe(1.2)
  })

  it('显式温度优先', async () => {
    await useLLMStore.getState().generate([{ role: 'user', content: 'hi' }], undefined, { temperature: 0.2 })
    const call = invokeMock.mock.calls.find(c => c[0] === 'llm:generate')
    expect((call?.[1] as { temperature?: number }).temperature).toBe(0.2)
  })

  it('非流式请求把显式输出额度交给主进程', async () => {
    await useLLMStore.getState().generate([{ role: 'user', content: 'hi' }], 'm1', { maxTokens: 160 })
    expect(invokeMock).toHaveBeenCalledWith('llm:generate', expect.objectContaining({ modelId: 'm1', maxTokens: 160 }))
  })

  it('流式请求同样注入', async () => {
    await useLLMStore.getState().generateStream([{ role: 'user', content: 'hi' }], {}, 'm1')
    const call = invokeMock.mock.calls.find(c => c[0] === 'llm:generate-stream')
    expect((call?.[2] as { temperature?: number }).temperature).toBe(1.2)
  })

  it('流式预算拒绝保留错误码并清理请求状态', async () => {
    const onError = vi.fn()
    const requestId = await useLLMStore.getState().generateStream([{ role: 'user', content: 'hi' }], { onError })
    const listener = onMock.mock.calls.find(([channel]) => channel === 'llm:stream-error')?.[1]
    listener?.({ requestId, error: '预算超限', code: 'context_budget_exceeded' })
    expect(onError).toHaveBeenCalledExactlyOnceWith('预算超限', 'context_budget_exceeded')
    expect(useLLMStore.getState().activeRequests.has(requestId)).toBe(false)
  })

  it('工作流与子 Agent 使用的生成入口在注册流监听前返回预算拒绝', async () => {
    const [model] = useLLMStore.getState().models
    useLLMStore.setState({ models: [{ ...model, contextWindow: 8192, maxInputTokens: 2048 }] })
    const messages = [{ role: 'user' as const, content: '正文'.repeat(1000) }]
    const onError = vi.fn()
    expect(await useLLMStore.getState().generateStream(messages, { onError })).toBe('')
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'context_budget_exceeded')
    expect(await useLLMStore.getState().generate(messages)).toMatchObject({ success: false, code: 'context_budget_exceeded' })
    await expect(requestStreamText({ modelId: model.id, messages }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'context_budget_exceeded' })
    expect(onMock).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  // 回归：直接调用 llm-store 的 JSON 站点（spawn-reviewers / 多草稿评分 /
  // architecture-workflow / character-archive-workflow）不经过 callLLM，
  // 不能让 Max 档把它们拉到 1.2。
  it('JSON 模式在 Max 档下仍用低温 0.3', async () => {
    await useLLMStore.getState().generate([{ role: 'user', content: 'hi' }], undefined, {
      responseFormat: { type: 'json_object' },
    })
    const call = invokeMock.mock.calls.find(c => c[0] === 'llm:generate')
    expect((call?.[1] as { temperature?: number }).temperature).toBe(0.3)
  })

  it('流式 JSON 模式同样低温 0.3', async () => {
    await useLLMStore.getState().generateStream([{ role: 'user', content: 'hi' }], {}, 'm1', {
      responseFormat: { type: 'json_object' },
    })
    const call = invokeMock.mock.calls.find(c => c[0] === 'llm:generate-stream')
    expect((call?.[2] as { temperature?: number }).temperature).toBe(0.3)
  })

  it('显式温度优先于 JSON 兜底', async () => {
    await useLLMStore.getState().generate([{ role: 'user', content: 'hi' }], undefined, {
      temperature: 0.2,
      responseFormat: { type: 'json_object' },
    })
    const call = invokeMock.mock.calls.find(c => c[0] === 'llm:generate')
    expect((call?.[1] as { temperature?: number }).temperature).toBe(0.2)
  })
})
