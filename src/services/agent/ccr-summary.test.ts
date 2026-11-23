import { installRendererAgentPorts } from '../agent-adapters/renderer-agent-ports'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildCcrSummaryPrompt, generateConversationSummary } from './ccr-summary'
import type { AgentMessage } from '../../stores/agent-store'
import type { ModelProfile } from '../../shared/ipc-channels'
import { t } from '../../shared/locale'

// mock llm-store 与 ipc-client：generateConversationSummary 失败路径需要断言
// generate 返回值 + db:log-llm-call 落库参数
const { mockLlmState, mockIpcInvoke } = vi.hoisted(() => ({
  mockLlmState: {
    generate: vi.fn(),
    getModelForPurpose: vi.fn(),
    models: [] as Array<Pick<ModelProfile, 'id' | 'contextWindow' | 'maxTokens' | 'maxInputTokens'> & Partial<Pick<ModelProfile, 'protocol'>>>,
  },
  mockIpcInvoke: vi.fn(),
}))

vi.mock('../../stores/llm-store', () => ({
  useLLMStore: { getState: () => mockLlmState },
}))

vi.mock('../ipc-client', () => ({
  ipc: { invoke: mockIpcInvoke },
}))

const batchMsg: AgentMessage[] = [{ id: 'm1', role: 'user', content: '第1条消息', createdAt: 0 }]

describe('buildCcrSummaryPrompt', () => {
  it('含旧摘要时以「旧摘要 + 新批」迭代输入', () => {
    const p = buildCcrSummaryPrompt('旧摘要内容', '新批内容')
    expect(p).toContain('旧摘要内容')
    expect(p).toContain('新批内容')
    // 旧摘要标记与新批标记分离
    expect(p.indexOf('旧摘要内容')).toBeLessThan(p.indexOf('新批内容'))
  })

  it('无旧摘要（首次压缩）时不含旧摘要标记', () => {
    const p = buildCcrSummaryPrompt('', '新批内容')
    expect(p).not.toContain('旧摘要')
    expect(p).toContain('新批内容')
  })

  it('W1：长度指令由 maxTokens 驱动（缺省 250 = 引入前文案；档位可给 200/400）', () => {
    expect(buildCcrSummaryPrompt('', '批')).toContain('250')
    expect(buildCcrSummaryPrompt('', '批', undefined, 200)).toContain('200')
    expect(buildCcrSummaryPrompt('', '批', undefined, 400)).toContain('400')
    // 字数提示按 ≈1.6 字/token 同步（250→400、200→320），不是写死的 400
    expect(buildCcrSummaryPrompt('', '批', undefined, 200)).toContain('320')
  })
})

describe('generateConversationSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLlmState.models.length = 0
    // 默认：未配置路由 → getModelForPurpose 返回 null → 回退 opts.modelId
    mockLlmState.getModelForPurpose.mockReturnValue(null)
    mockLlmState.generate.mockResolvedValue({
      success: false, error: 'x', content: '', usage: undefined,
    })
  })
  it('生成失败时 throw 且落库 success:0（mock ipc 捕获 db:log-llm-call 参数）', async () => {
    await expect(generateConversationSummary({
      oldSummary: '',
      batch: batchMsg,
      modelId: 'agent-model',
    })).rejects.toThrow('x')

    const logCall = mockIpcInvoke.mock.calls.find(c => c[0] === 'db:log-llm-call')
    expect(logCall).toBeDefined()
    expect(logCall![1]).toMatchObject({
      model_id: 'agent-model',
      purpose: 'ccr_summary',
      success: 0,
      error_message: 'x',
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    })
  })

  it('走 budget 路由：getModelForPurpose(\'summarize\') 优先于 opts.modelId 且落库路由结果', async () => {
    mockLlmState.generate.mockResolvedValue({
      success: true,
      content: '迭代摘要 v1',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0 },
    })
    mockLlmState.getModelForPurpose.mockReturnValue('budget-model')

    const summary = await generateConversationSummary({
      oldSummary: '旧摘要',
      batch: batchMsg,
      modelId: 'agent-model',
    })
    expect(summary).toBe('迭代摘要 v1')
    expect(mockLlmState.generate).toHaveBeenCalledWith(
      [{ role: 'user', content: expect.stringContaining('第1条消息') }],
      'budget-model',
      expect.objectContaining({ temperature: 0.2 }),
    )
    const logCall = mockIpcInvoke.mock.calls.find(c => c[0] === 'db:log-llm-call')
    expect(logCall).toBeDefined()
    expect(logCall![1]).toMatchObject({ model_id: 'budget-model', success: 1 })
  })

  it('按小摘要模型的输入和输出上限分块，原文从首到尾覆盖', async () => {
    mockLlmState.getModelForPurpose.mockReturnValue('budget-model')
    mockLlmState.models.push(
      { id: 'agent-model', contextWindow: 131072, maxTokens: 8192 },
      { id: 'budget-model', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 160 },
    )
    const content = ('边🙂\\"\n\t\u0000尾').repeat(220)
    mockLlmState.generate.mockResolvedValueOnce({ success: true, content: '分块摘要一\n\n[可复用事实]\n- 首块事实' })
      .mockResolvedValue({ success: true, content: '合并摘要\n\n[可复用事实]\n- 尾块事实' })
    const summary = await generateConversationSummary({
      oldSummary: '原有摘要', batch: [{ ...batchMsg[0], content }], modelId: 'agent-model', maxTokens: 400,
    })
    expect(summary).toContain('合并摘要')
    const calls = mockLlmState.generate.mock.calls
    expect(calls.length).toBeGreaterThan(1)
    const fragments = calls.map(([messages, model, options]) => {
      expect(model).toBe('budget-model')
      expect(options.maxTokens).toBe(160)
      expect(Buffer.byteLength(JSON.stringify({ messages }))).toBeLessThanOrEqual(2400)
      expect(messages[0].content).toContain('160')
      const prefix = `${t('ccr.batchLabel')}\n`
      const suffix = `\n\n${t('ccr.sharedFactsInstruction')}`
      const prompt = messages[0].content as string
      const fragment = prompt.slice(prompt.indexOf(prefix) + prefix.length, prompt.lastIndexOf(suffix))
      expect(Buffer.from(fragment).toString('utf8')).toBe(fragment)
      return fragment
    })
    expect(calls[0][0][0].content).toContain('原有摘要')
    expect(calls[1][0][0].content).toContain('分块摘要一')
    expect(fragments.join('')).toBe(`${t('ccr.roleUser')}: ${content}`)
    const writes = mockIpcInvoke.mock.calls.filter(c => c[0] === 'memory:write')
    expect(writes).toHaveLength(1)
    expect(writes[0][2]).toContain('- 首块事实')
    expect(writes[0][2]).toContain('- 尾块事实')
  })

  it('固定输入放不下时不给模型发请求', async () => {
    mockLlmState.models.push({ id: 'agent-model', contextWindow: 8192, maxInputTokens: 64, maxTokens: 200 })
    await expect(generateConversationSummary({ oldSummary: '', batch: batchMsg, modelId: 'agent-model' }))
      .rejects.toThrow(t('ccr.requestTooLarge'))
    expect(mockLlmState.generate).not.toHaveBeenCalled()
  })

  it('Gemini 分块计入实际 contents 封套的开销', async () => {
    mockLlmState.models.push({ id: 'agent-model', protocol: 'gemini', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 200 })
    mockLlmState.generate.mockResolvedValue({ success: true, content: '滚动摘要' })
    await generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(1600) }], modelId: 'agent-model',
    })
    expect(mockLlmState.generate.mock.calls.length).toBeGreaterThan(1)
    for (const [messages] of mockLlmState.generate.mock.calls) {
      const payload = { contents: [{ role: 'user', parts: [{ text: messages[0].content }] }] }
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(2400)
    }
  })

  it('来源失效后停止后续调用和事实写入', async () => {
    let current = true
    mockLlmState.models.push({ id: 'agent-model', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 200 })
    mockLlmState.generate.mockImplementationOnce(async () => {
      current = false
      return { success: true, content: '分块摘要\n\n[可复用事实]\n- 来源已失效' }
    })
    await expect(generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(3000) }], modelId: 'agent-model',
      isSourceCurrent: () => current,
    })).rejects.toThrow()
    expect(mockLlmState.generate).toHaveBeenCalledTimes(1)
    expect(mockIpcInvoke).not.toHaveBeenCalledWith('memory:write', expect.anything(), expect.anything())
  })

  it('分块超过单次压缩的调用额度时保留来源，不发布部分事实', async () => {
    mockLlmState.models.push({ id: 'agent-model', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 200 })
    mockLlmState.generate.mockResolvedValue({ success: true, content: '分块摘要\n\n[可复用事实]\n- 分块事实' })
    await expect(generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(30000) }], modelId: 'agent-model',
    })).rejects.toThrow(t('ccr.requestCallLimit'))
    expect(mockLlmState.generate).not.toHaveBeenCalled()
    await expect(generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(25000) }], modelId: 'agent-model',
    })).rejects.toThrow(t('ccr.requestCallLimit'))
    expect(mockLlmState.generate).toHaveBeenCalledTimes(32)
    expect(mockIpcInvoke.mock.calls.some(c => c[0] === 'memory:write')).toBe(false)
  })

  it('后续块返回空摘要时终止压缩，不把已处理的块当作完整结果', async () => {
    mockLlmState.models.push({ id: 'agent-model', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 200 })
    mockLlmState.generate.mockResolvedValueOnce({ success: true, content: '首块摘要\n\n[可复用事实]\n- 候选事实' })
      .mockResolvedValue({ success: true, content: '  \n' })
    await expect(generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(3000) }], modelId: 'agent-model',
    })).rejects.toThrow(t('ccr.emptySummary'))
    expect(mockLlmState.generate).toHaveBeenCalledTimes(2)
    expect(mockIpcInvoke.mock.calls.some(c => c[0] === 'memory:write')).toBe(false)
  })
})

describe('SharedContext：压缩摘要附带提取可复用事实（P3）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLlmState.models.length = 0
    mockLlmState.getModelForPurpose.mockReturnValue(null)
    // memory:read shared.md 默认不存在（返回 null）
    mockIpcInvoke.mockResolvedValue(null)
  })

  it('prompt 含提取指令且 [可复用事实] 机器锚点在批文本之后（三语字面量不翻译）', () => {
    const p = buildCcrSummaryPrompt('', '新批内容')
    expect(p).toContain('[可复用事实]')
    expect(p).toContain('3-5 条') // 审查裁决 Important-1：数量约束（防一次性琐碎事实挤占 50 条上限）
    expect(p.indexOf('[可复用事实]')).toBeGreaterThan(p.indexOf('新批内容'))
  })

  it('生成成功 → 解析 [可复用事实] → 合并写 shared.md（写失败降级不阻断）', async () => {
    mockLlmState.generate.mockResolvedValue({
      success: true,
      content: '汇总摘要 v1\n\n[可复用事实]\n- 用户偏好爽文节奏\n- 主角名苏晚晴',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0 },
    })
    const summary = await generateConversationSummary({ oldSummary: '', batch: batchMsg, modelId: 'agent-model' })
    expect(summary).toBe('汇总摘要 v1\n\n[可复用事实]\n- 用户偏好爽文节奏\n- 主角名苏晚晴') // 摘要内容不变
    const read = mockIpcInvoke.mock.calls.find(c => c[0] === 'memory:read')
    expect(read).toBeDefined()
    expect(read![1]).toBe('shared.md')
    const write = mockIpcInvoke.mock.calls.find(c => c[0] === 'memory:write')
    expect(write).toBeDefined()
    expect(write![1]).toBe('shared.md')
    expect(write![2]).toContain('- 用户偏好爽文节奏')
    expect(write![2]).toContain('- 主角名苏晚晴')
  })

  it('摘要无 [可复用事实] 段 → 不写 shared.md（幂等）', async () => {
    mockLlmState.generate.mockResolvedValue({
      success: true, content: '纯摘要', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 0 },
    })
    await generateConversationSummary({ oldSummary: '', batch: batchMsg, modelId: 'agent-model' })
    const writes = mockIpcInvoke.mock.calls.filter(c => c[0] === 'memory:write')
    expect(writes).toHaveLength(0)
  })

  it('事务候选合并所有成功分块的事实，且不接触项目记忆文件', async () => {
    const collectFacts = vi.fn()
    mockLlmState.models.push({ id: 'agent-model', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 200 })
    mockLlmState.generate
      .mockResolvedValueOnce({ success: true, content: '首块摘要\n\n[可复用事实]\n- 同一事实\n- 首块事实' })
      .mockImplementation(async () => {
        expect(collectFacts).not.toHaveBeenCalled()
        return { success: true, content: '合并摘要\n\n[可复用事实]\n- 同一事实\n- 后续事实' }
      })

    await expect(generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(3000) }], modelId: 'agent-model', collectFacts,
    })).resolves.toContain('合并摘要')

    expect(mockLlmState.generate.mock.calls.length).toBeGreaterThan(1)
    expect(collectFacts).toHaveBeenCalledExactlyOnceWith(['同一事实', '首块事实', '后续事实'])
    expect(mockIpcInvoke.mock.calls.some(([channel]) => channel === 'memory:read' || channel === 'memory:write')).toBe(false)
  })

  it('手动事务候选可收集事实，费用回报仍保持独立', async () => {
    const collectFacts = vi.fn()
    const onUsage = vi.fn()
    mockLlmState.generate.mockResolvedValue({ success: true, content: '摘要\n\n[可复用事实]\n- 手动候选' })

    await generateConversationSummary({
      oldSummary: '', batch: batchMsg, modelId: 'agent-model', collectFacts,
      manual: { focus: '角色决策', onUsage },
    })

    expect(mockLlmState.generate.mock.calls[0][0][0].content).toContain(t('ccr.sharedFactsInstruction'))
    expect(collectFacts).toHaveBeenCalledExactlyOnceWith(['手动候选'])
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(null)
    expect(mockIpcInvoke.mock.calls.some(([channel]) => channel === 'memory:read' || channel === 'memory:write')).toBe(false)
  })

  it.each(['失效', '空摘要'])('后续分块%s时不交出之前收集的事务候选', async failure => {
    const collectFacts = vi.fn()
    let current = true
    mockLlmState.models.push({ id: 'agent-model', contextWindow: 8192, maxInputTokens: 2400, maxTokens: 200 })
    mockLlmState.generate
      .mockResolvedValueOnce({ success: true, content: '首块摘要\n\n[可复用事实]\n- 首块事实' })
      .mockImplementationOnce(async () => {
        current = failure !== '失效'
        return { success: true, content: current ? '' : '末块摘要\n\n[可复用事实]\n- 迟到事实' }
      })

    await expect(generateConversationSummary({
      oldSummary: '', batch: [{ ...batchMsg[0], content: '批'.repeat(3000) }], modelId: 'agent-model', collectFacts,
      isSourceCurrent: () => current,
    })).rejects.toThrow()

    expect(mockLlmState.generate).toHaveBeenCalledTimes(2)
    expect(collectFacts).not.toHaveBeenCalled()
    expect(mockIpcInvoke.mock.calls.some(([channel]) => channel === 'memory:read' || channel === 'memory:write')).toBe(false)
  })

  it('手动候选记录用量并传达焦点，生成期间不写项目记忆', async () => {
    const onUsage = vi.fn()
    mockLlmState.generate.mockResolvedValue({ success: true, content: '摘要\n\n[可复用事实]\n- 预览候选' })
    await generateConversationSummary({
      oldSummary: '', batch: batchMsg, modelId: 'agent-model',
      manual: { focus: '保留 $1 角色决策', onUsage },
    })
    const prompt = mockLlmState.generate.mock.calls[0][0][0].content
    expect(prompt).toContain('保留 $1 角色决策')
    expect(prompt).not.toContain(t('ccr.sharedFactsInstruction'))
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(null)
    expect(mockIpcInvoke.mock.calls.some(c => c[0] === 'memory:read' || c[0] === 'memory:write')).toBe(false)
  })

  it('读取 shared.md 时来源失效，阻止写回并丢弃摘要结果', async () => {
    let current = true
    mockLlmState.generate.mockResolvedValue({ success: true, content: '摘要\n\n[可复用事实]\n- 迟到事实' })
    mockIpcInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'memory:read') current = false
      return null
    })
    await expect(generateConversationSummary({
      oldSummary: '', batch: batchMsg, modelId: 'agent-model', isSourceCurrent: () => current,
    })).rejects.toThrow()
    expect(mockIpcInvoke).toHaveBeenCalledWith('memory:read', 'shared.md')
    expect(mockIpcInvoke.mock.calls.some(c => c[0] === 'memory:write')).toBe(false)
  })
})

installRendererAgentPorts()
