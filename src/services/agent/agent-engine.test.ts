import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { runAgentLoop, computeMessageBudget, isRecoverableError, type LLMMessage, type AgentEngineDeps, type AgentEngineOptions, type ToolCallInfo } from './agent-engine'
import { estimateTokens } from './token-budget'
import { toolRegistry, buildAgentTool } from './tool-registry'
import { createTurn } from './turn'
import { t } from '../../shared/locale'
import { LLMRequestBudgetError } from '../../shared/llm-request-budget'

/** 测试专用纯内存工具名（不触碰 IPC） */
const TEST_TOOL_NAME = 'agent_test_echo'

/** 注册一个纯内存 echo 工具（执行后固定返回成功结果） */
function registerEchoTool(): void {
  toolRegistry.register(
    buildAgentTool({
      name: TEST_TOOL_NAME,
      description: 'test echo tool',
      source: 'builtin',
      inputSchema: { type: 'object', properties: {} },
      requiresConfirmation: false,
      execute: async () => ({ success: true, content: 'echo: ok' }),
    }),
  )
}

/** 构造最小 callbacks（无断言，仅收集调用） */
function createCallbacks() {
  return {
    onTextChunk: vi.fn(),
    onToolCallStart: vi.fn(),
    onToolCallComplete: vi.fn(),
    // 默认 mock 需带引擎实参类型（ToolCallInfo）：零参推导会让 ReturnType 变成 Mock<() => …>，
    // M1 测试里带参 spy 覆写（onToolCallConfirmRequired(tc)）将无法赋值（tsc 733 类型错误）
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 参数仅用于对齐类型签名
    onToolCallConfirmRequired: vi.fn(async (_toolCall: ToolCallInfo) => false),
    onProgress: vi.fn(),
    onTurn: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
  } as const
}

/**
 * 运行 agent 循环：
 * responses 按序作为每次 LLM 生成的返回值；messagesLog 收集每次 generateFn 收到的消息副本
 * deps 可选（D6-2 写盘引用）：传入 runAgentLoop 第 9 参（8 参 options 由本任务起预留，D7-1 消费）
 */
async function runLoopWithResponses(
  responses: string[],
  deps?: AgentEngineDeps,
  options?: AgentEngineOptions,
  /** 第 3 参起可选：本轮用户消息（W4 未完成自检需要"多步请求"文本） */
  userMessage = '测试用户消息',
): Promise<{ generateFn: ReturnType<typeof vi.fn>; messagesLog: LLMMessage[][]; callbacks: ReturnType<typeof createCallbacks> }> {
  const messagesLog: LLMMessage[][] = []
  const generateFn = vi.fn((messages: LLMMessage[]): Promise<string> => {
    // 浅拷贝快照：compressMessagesToBudget 在预算内返回原数组引用（token-budget.ts:544），
    // 引擎随后仍会继续向其 push 新消息——直接存引用会让 messagesLog 全部别名到循环结束后的最终态
    messagesLog.push([...messages])
    return Promise.resolve(responses.shift() ?? '')
  })
  const callbacks = createCallbacks()
  await runAgentLoop('system prompt', [], userMessage, 'test-model', generateFn, callbacks, undefined, options, deps)
  return { generateFn, messagesLog, callbacks }
}

/** 取第 n 次 LLM 调用收到的最后一则 user 消息（即上一轮注入的 observation/诊断） */
function lastUserMessage(messagesLog: LLMMessage[][], callIndex: number): string {
  const messages = messagesLog[callIndex]
  const last = messages[messages.length - 1]
  expect(last.role).toBe('user')
  return last.content
}

describe('W4（批 3）：弱档未完成自检', () => {
  const nudgeHead = t('engine.unfinishedCheckNudge').slice(0, 12)

  it('启用 + 多步请求 + 首轮无工具调用 → 注入一次提醒并继续（调用 2 次）', async () => {
    const { generateFn, messagesLog, callbacks } = await runLoopWithResponses(
      ['我完成了第一步。', '好的，我继续完成第二步。'],
      undefined,
      { unfinishedCheck: true },
      '先写第 1 章，然后检查伏笔',
    )
    expect(generateFn).toHaveBeenCalledTimes(2)
    // 第二次调用能看到提醒（且是 user role，附在本轮回复之后）
    const second = messagesLog[1]
    expect(second.some(m => m.role === 'user' && m.content.includes(nudgeHead))).toBe(true)
    expect(callbacks.onDone).toHaveBeenCalled()
  })

  it('未启用（默认）→ 不注入，直接收尾（调用 1 次）', async () => {
    const { generateFn, messagesLog } = await runLoopWithResponses(
      ['我完成了第一步。'], undefined, undefined, '先写第 1 章，然后检查伏笔',
    )
    expect(generateFn).toHaveBeenCalledTimes(1)
    expect(messagesLog[0].some(m => m.content.includes(nudgeHead))).toBe(false)
  })

  it('单步请求 → 不注入（宁可漏判，也不把简单请求变啰嗦）', async () => {
    const { generateFn } = await runLoopWithResponses(
      ['好的。'], undefined, { unfinishedCheck: true }, '写第 1 章',
    )
    expect(generateFn).toHaveBeenCalledTimes(1)
  })

  it('提醒**每轮至多一次**：连续三轮无工具调用也只注入一次（调用 2 次而非 3 次）', async () => {
    const { generateFn, messagesLog } = await runLoopWithResponses(
      ['a', 'b', 'c'], undefined, { unfinishedCheck: true }, '先写第 1 章，然后检查伏笔',
    )
    expect(generateFn).toHaveBeenCalledTimes(2)
    const injected = messagesLog.flat().filter(m => m.content.includes(nudgeHead))
    expect(injected).toHaveLength(1)
  })
})

describe('agent-engine 工具解析错误反馈', () => {
  // ⚠️ zh-CN 字面量断言说明（H1 补强）：本组用例直接断言诊断文案的中文字面量
  // （如「以下工具调用未能解析，已忽略」「请根据上述诊断修正」）——这些文案来自
  // t('engine.parsePartialDiagnosis')/t('engine.parseDiagnosis') 等 locale 键，测试未 mock
  // locale，输出按当前导出 locale（zh-CN）求值。若 locale 初始化/默认值变化，此类
  // 字面量断言必须同步改为按键值用 t() 计算，防止「i18n 输出受 locale 影响」静默漂移。
  beforeEach(() => {
    registerEchoTool()
  })

  afterEach(() => {
    toolRegistry.unregister(TEST_TOOL_NAME)
  })

  it('部分成功 + 部分解析失败：失败项诊断注入 observation（不再静默）', async () => {
    // 第一轮：一条合法 tool_call + 一条损坏的 tool_call（解析失败）
    const responses = [
      [
        '让我先调用一下工具。',
        '<tool_call>',
        '{"name": "agent_test_echo", "arguments": {"msg": "hello"}}',
        '</tool_call>',
        '<tool_call>',
        '这是损坏的调用，不是 JSON',
        '</tool_call>',
      ].join('\n'),
      // 第二轮：LLM 已看到诊断，正常回答且不再调用工具
      '好的，下面是回答。',
    ]

    const { generateFn, messagesLog, callbacks } = await runLoopWithResponses(responses)

    expect(generateFn).toHaveBeenCalledTimes(2)
    // 第二轮收到的 observation 必须包含「部分解析失败」诊断（此前被静默丢弃）
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain('以下工具调用未能解析，已忽略')
    expect(observation).toContain('这是损坏的调用，不是 JSON') // 失败项原始内容透出
    expect(observation).toContain('修复建议') // 诊断附带建议
    // 成功的 tool 结果仍保留在 observation 中（未因诊断注入而中断执行链）
    expect(observation).toContain('<tool_result name="agent_test_echo">')
    expect(observation).toContain('echo: ok')
    // 工具真实执行成功
    expect(callbacks.onToolCallComplete).toHaveBeenCalledTimes(1)
    expect(callbacks.onToolCallComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: TEST_TOOL_NAME,
        status: 'completed',
        // 工具耗时（UI 工具行展示）必须在 complete 回调前写入
        duration_ms: expect.any(Number),
      }),
    )
    expect(callbacks.onDone).toHaveBeenCalled()
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it('全失败场景保持既有行为（诊断注入独立消息）', async () => {
    // 第一轮：只有一条损坏的 tool_call（全失败 → 既有独立诊断消息路径）
    const responses = [
      '<tool_call>\n这不是 JSON\n</tool_call>',
      // 第二轮：LLM 修正后正常回答
      '好的，已修正。',
    ]

    const { generateFn, messagesLog, callbacks } = await runLoopWithResponses(responses)

    expect(generateFn).toHaveBeenCalledTimes(2)
    // 全失败时为独立 user 诊断消息（parseDiagnosis 模板，含 {feedback} 展开后文本）
    const diagnosis = lastUserMessage(messagesLog, 1)
    expect(diagnosis).toContain('系统诊断')
    expect(diagnosis).toContain('这不是 JSON')
    expect(diagnosis).toContain('请根据上述诊断修正')
    // 全失败不执行任何工具
    expect(callbacks.onToolCallStart).not.toHaveBeenCalled()
    expect(callbacks.onToolCallComplete).not.toHaveBeenCalled()
    expect(callbacks.onDone).toHaveBeenCalled()
  })

  it('无解析失败不注入诊断', async () => {
    // 第一轮：唯一一条合法 tool_call（无解析错误）→ 正常执行
    const responses = [
      '<tool_call>\n{"name": "agent_test_echo", "arguments": {}}\n</tool_call>',
      '好的，执行完成。',
    ]

    const { generateFn, messagesLog, callbacks } = await runLoopWithResponses(responses)

    expect(generateFn).toHaveBeenCalledTimes(2)
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain('<tool_result name="agent_test_echo">')
    // 无诊断注入
    expect(observation).not.toContain('解析失败')
    expect(observation).not.toContain('未能解析')
    expect(callbacks.onToolCallComplete).toHaveBeenCalledTimes(1)
    expect(callbacks.onDone).toHaveBeenCalled()
  })
})

describe('空结果占位注入（D6-1）', () => {
  // 成功但 content 为空的工具：runLoopWithResponses 不负责注册工具，
  // 此处自建 empty_tool / blank_tool 并经全局 toolRegistry 注册（参照 registerEchoTool 模式）
  const EMPTY_TOOL_NAME = 'empty_tool'
  const BLANK_TOOL_NAME = 'blank_tool'

  beforeEach(() => {
    toolRegistry.register(
      buildAgentTool({
        name: EMPTY_TOOL_NAME,
        description: 'empty result tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: '' }),
      }),
    )
    toolRegistry.register(
      buildAgentTool({
        name: BLANK_TOOL_NAME,
        description: 'blank result tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: ' \n\t  \n ' }),
      }),
    )
  })

  afterEach(() => {
    toolRegistry.unregister(EMPTY_TOOL_NAME)
    toolRegistry.unregister(BLANK_TOOL_NAME)
  })

  it('成功但内容为空的工具 → observation 注入占位文本而非空壳', async () => {
    const { messagesLog, callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${EMPTY_TOOL_NAME}","arguments":{}}</tool_call>`,
      '最终回复',
    ])
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain(`${EMPTY_TOOL_NAME} 已完成，无输出`)
    expect(lastUser?.content).not.toContain(`<tool_result name="${EMPTY_TOOL_NAME}">\n\n</tool_result>`)
    expect(callbacks.onDone).toHaveBeenCalled()
  })

  it('纯空白内容（含换行/空格）同样注入占位', async () => {
    const { messagesLog } = await runLoopWithResponses([
      `<tool_call>{"name":"${BLANK_TOOL_NAME}","arguments":{}}</tool_call>`,
      '最终回复',
    ])
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain('已完成，无输出')
  })
})

describe('长结果写盘引用（D6-2）', () => {
  const LONG_TOOL_NAME = 'long_tool'
  const SHORT_TOOL_NAME = 'short_tool'
  const longContent = '中'.repeat(1200) // 中文 1.5 token/字 ≈ 1800 tokens > 800
  // 长度超过 512 Ki UTF-16 代码单元且估计 tokens > 800：空格分词保证启发式不把整串
  // 低估为 1 个词（estimateTokensHeuristic 的 wordRegex 按 [a-zA-Z0-9]+ 计词），
  // 从而应触发的 shouldSpill 判定落在「length 超限」而非「est 不足」条件上
  const overSpill = 'x '.repeat(262_145) // 524,290 个代码单元，超过全文保存上限 524,288。
  const OVER_TOOL_NAME = 'over_limit_tool'

  beforeEach(() => {
    toolRegistry.register(
      buildAgentTool({
        name: LONG_TOOL_NAME,
        description: 'long result tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: longContent }),
      }),
    )
    toolRegistry.register(
      buildAgentTool({
        name: SHORT_TOOL_NAME,
        description: 'short result tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: 'short: ok' }),
      }),
    )
    toolRegistry.register(
      buildAgentTool({
        name: OVER_TOOL_NAME,
        description: 'over 512KB result tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: overSpill }),
      }),
    )
  })

  afterEach(() => {
    toolRegistry.unregister(LONG_TOOL_NAME)
    toolRegistry.unregister(SHORT_TOOL_NAME)
    toolRegistry.unregister(OVER_TOOL_NAME)
  })

  it('>800 token 结果 → 写盘 + 注入路径/摘要/总数', async () => {
    const writeResultMock = vi.fn(async () => ({ success: true, path: 'C:\\Users\\test\\.novelforge\\agent-results\\abc123.txt' }))
    const { messagesLog } = await runLoopWithResponses(
      [`<tool_call>{"name":"${LONG_TOOL_NAME}","arguments":{}}</tool_call>`, '最终回复'],
      { writeResult: writeResultMock },
    )
    expect(writeResultMock).toHaveBeenCalledWith(longContent)
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain('已写入') // engine.resultSpilledToDisk 中文文案
    expect(lastUser?.content).toContain('abc123.txt')
    expect(lastUser?.content).not.toContain(longContent.slice(0, 500)) // 全文不进上下文
  })

  it('≤800 token 结果 → 不写盘，原样注入', async () => {
    const spy = vi.fn(async () => ({ success: false, error: 'unexpected write' }))
    const { messagesLog } = await runLoopWithResponses(
      [`<tool_call>{"name":"${SHORT_TOOL_NAME}","arguments":{}}</tool_call>`, '最终回复'],
      { writeResult: spy },
    )
    expect(spy).not.toHaveBeenCalled()
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain(SHORT_TOOL_NAME)
    expect(lastUser?.content).toContain('short: ok')
  })

  it('写盘失败 → 回退截断注入（降级路径）', async () => {
    const failMock = vi.fn(async () => ({ success: false, error: 'disk full' }))
    const { messagesLog } = await runLoopWithResponses(
      [`<tool_call>{"name":"${LONG_TOOL_NAME}","arguments":{}}</tool_call>`, '最终回复'],
      { writeResult: failMock },
    )
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain('<tool_result') // 截断注入形态
  })

  it('未注入 deps → 行为兼容（截断注入）', async () => {
    const { messagesLog } = await runLoopWithResponses([
      `<tool_call>{"name":"${LONG_TOOL_NAME}","arguments":{}}</tool_call>`,
      '最终回复',
    ])
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain('<tool_result')
  })

  it('全文超过保存长度上限时回退到截断注入', async () => {
    // 内容估算超过正文注入上限，但代码单元总数也超过全文保存上限。
    const spy = vi.fn(async (content: string) => { void content; return { success: true, path: 'C:\\Users\\test\\.novelforge\\agent-results\\abc123.txt' } })
    const { messagesLog } = await runLoopWithResponses(
      [`<tool_call>{"name":"${OVER_TOOL_NAME}","arguments":{}}</tool_call>`, '最终回复'],
      { writeResult: spy },
    )
    expect(spy).not.toHaveBeenCalled()
    const lastUser = messagesLog[messagesLog.length - 1].filter(m => m.role === 'user').at(-1)
    expect(lastUser?.content).toContain('<tool_result')
    expect(lastUser?.content).toContain('内容已截断') // truncateResult 注入截断通知（est > 800）
    expect(lastUser?.content).not.toContain('全文已写入') // 未走 spill 文案
  })

  it('同内容两次 → 写盘调用 content 相同（决策冻结确定性）', async () => {
    // 独立 spy：避免共享 writeResultMock 的调用计数被同 describe 其他用例污染
    // 带参 mock（供 mock.calls[0] 断言）：无参/下划线前缀会被 tsc 或 eslint 判为未使用，用 void 显式引用
    const spy = vi.fn(async (content: string) => { void content; return { success: true, path: 'C:\\Users\\test\\.novelforge\\agent-results\\abc123.txt' } })
    await runLoopWithResponses(
      [
        `<tool_call>{"name":"${LONG_TOOL_NAME}","arguments":{}}</tool_call>`,
        `<tool_call>{"name":"${LONG_TOOL_NAME}","arguments":{}}</tool_call>`,
        '最终回复',
      ],
      { writeResult: spy },
    )
    expect(spy).toHaveBeenCalledTimes(2)
    const [first, second] = spy.mock.calls.map(c => c[0])
    expect(first).toBe(second)
  })
})

describe('工具续行按预算引用只读结果', () => {
  it.each(['fits', 'stored', 'failed', 'unchecked'] as const)('仅在实际超限且可靠落盘时替换只读结果（%s）', async mode => {
    const content = `回读证据。${'甲'.repeat(425)}末尾原文`
    expect(estimateTokens(content)).toBeLessThan(800)
    const read = buildAgentTool({
      name: 'budget_read', description: '读取', source: 'builtin', requiresConfirmation: false, isReadOnly: true,
      inputSchema: { type: 'object', properties: {} }, execute: vi.fn(async () => ({ success: true, content })),
    })
    const write = buildAgentTool({
      name: 'budget_write', description: '写入', source: 'builtin', requiresConfirmation: false, isReadOnly: false,
      inputSchema: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ success: true, content: '完成写入，回执 receipt-W' })),
    })
    const sourceHash = 'a'.repeat(64)
    const writeResult = vi.fn(async () => mode === 'failed' ? { success: false } : {
      success: true, path: `C:\\Local\\agent-results\\${sourceHash}.txt`, sourceHash: mode === 'unchecked' ? undefined : sourceHash,
      reference: { uri: `agent-result://${sourceHash}`, conversationId: 'source-chat' },
    })
    const results = await runLoopWithResponses([
      '<tool_call>{"name":"budget_read","arguments":{}}</tool_call>\n<tool_call>{"name":"budget_write","arguments":{}}</tool_call>',
      '继续完成',
    ], { writeResult, tools: { get: name => [read, write].find(tool => tool.name === name), listAll: () => [read, write] } }, {
      initialRequestBudgeted: true, textInputBudget: { protocol: 'openai', limit: mode === 'fits' ? 4000 : 1250 },
    })

    expect(read.execute).toHaveBeenCalledOnce()
    expect(write.execute).toHaveBeenCalledOnce()
    if (mode === 'fits') {
      expect(writeResult).not.toHaveBeenCalled()
      expect(lastUserMessage(results.messagesLog, 1)).toContain(content)
    } else {
      expect(writeResult).toHaveBeenCalledExactlyOnceWith(content)
      if (mode === 'failed' || mode === 'unchecked') {
        expect(results.generateFn).toHaveBeenCalledOnce()
        expect(results.callbacks.onError).toHaveBeenCalledWith(t('error.llmContextBudgetExceeded'))
      } else {
        const reply = lastUserMessage(results.messagesLog, 1)
        expect(reply).toContain('回读证据')
        expect(reply).toContain(`agent-result://${sourceHash}`)
        expect(reply).not.toContain('C:\\Local')
        expect(reply).toContain(`SHA-256: ${sourceHash}`)
        expect(reply).toContain('完成写入，回执 receipt-W')
        expect(reply).not.toContain('末尾原文')
        expect(results.callbacks.onDone.mock.lastCall?.[1]).toContainEqual(expect.objectContaining({
          toolName: 'budget_read', resultReference: { uri: `agent-result://${sourceHash}`, conversationId: 'source-chat' },
        }))
        expect(results.callbacks.onError).not.toHaveBeenCalled()
      }
    }
  })
})

/** 消息 token 总和（恢复阶梯降档压缩断言），基于 estimateTokens */
function sumTokens(msgs: LLMMessage[]): number {
  return msgs.reduce((sum, m) => sum + estimateTokens(m.content), 0)
}

describe('动态预算与恢复阶梯（D7-1）', () => {
  it('预测工具结果超窗后等写入回执齐备，再用压缩历史续行一次', async () => {
    const timeline: string[] = []
    const write = buildAgentTool({
      name: 'forecast_write', description: '测试写入', source: 'builtin',
      inputSchema: { type: 'object', properties: {} }, isReadOnly: false, requiresConfirmation: false,
      execute: vi.fn(async () => { timeline.push('write'); return { success: true, content: '写入回执 W' } }),
    })
    const history: LLMMessage[] = [
      { role: 'user', content: '旧原文 ' + 'archive '.repeat(230) }, { role: 'assistant', content: '旧回合答复' },
    ]
    const requests: LLMMessage[][] = []
    const generate = vi.fn(async (messages: LLMMessage[]) => {
      requests.push(messages.map(message => ({ ...message })))
      return requests.length <= 2 ? `<tool_call>{"name":"forecast_write","arguments":{"revision":${requests.length}}}</tool_call>` : '完成'
    })
    const compactHistory = vi.fn(async () => {
      timeline.push('compact')
      return { systemPrompt: '新摘要', archivedHistory: history }
    })
    await runAgentLoop('system', history, '当前任务', 'test-model', generate, createCallbacks(), undefined, {
      initialRequestBudgeted: true, textInputBudget: { protocol: 'openai', limit: 3500, preferred: 3500 },
    }, { compactHistory, tools: { get: name => name === write.name ? write : undefined, listAll: () => [write] } })

    expect(timeline).toEqual(['write', 'compact', 'write'])
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(requests[1][0]).toEqual({ role: 'system', content: '新摘要' })
    expect(requests[1].map(message => message.content).join('\n')).toContain('写入回执 W')
    expect(requests[1].map(message => message.content).join('\n')).not.toContain('旧原文')
    expect(requests[2].at(-4)?.content).toContain('forecast_write')
    expect(requests[2].at(-3)?.content).toContain('写入回执 W')
  })

  it('同一工具已有小结果样本时，重复读取沿用实测结果而不触发摘要', async () => {
    const read = buildAgentTool({
      name: 'forecast_read', description: '测试读取', source: 'builtin',
      inputSchema: { type: 'object', properties: {} }, isReadOnly: true, requiresConfirmation: false,
      execute: vi.fn(async () => ({ success: true, content: '少量结果' })),
    })
    const readCall = '<tool_call>{"name":"forecast_read","arguments":{}}</tool_call>'
    const generate = vi.fn().mockResolvedValueOnce(readCall).mockResolvedValueOnce(`${readCall}\n${readCall}`).mockResolvedValueOnce('完成')
    const compactHistory = vi.fn()
    const history: LLMMessage[] = [{ role: 'user', content: 'history '.repeat(80) }]
    await runAgentLoop('system', history, '当前任务', 'test-model', generate, createCallbacks(), undefined, {
      initialRequestBudgeted: true, textInputBudget: { protocol: 'openai', limit: 4500 },
    }, { compactHistory, tools: { get: name => name === read.name ? read : undefined, listAll: () => [read] } })

    expect(read.execute).toHaveBeenCalledTimes(3)
    expect(generate).toHaveBeenCalledTimes(3)
    expect(compactHistory).not.toHaveBeenCalled()
  })

  it.each([2500, 350])('工具轮按厂商输入上限 %d 预检，始终保留写入回执', async limit => {
    const execute = vi.fn(async () => ({ success: true, content: `写入回执 receipt-42 ${'detail '.repeat(250)}` }))
    const tool = buildAgentTool({
      name: 'budget_write', description: '测试写入', source: 'builtin',
      inputSchema: { type: 'object', properties: {} }, isReadOnly: false, requiresConfirmation: false, execute,
    })
    const generate = vi.fn<(messages: LLMMessage[]) => Promise<string>>()
      .mockResolvedValueOnce('<tool_call>{"name":"budget_write","arguments":{}}</tool_call>')
      .mockResolvedValueOnce('写入已完成')
    const callbacks = createCallbacks()
    const oldHistory: LLMMessage[] = [
      { role: 'user', content: '旧对话 ' + 'material '.repeat(250) }, { role: 'assistant', content: '旧答复' },
    ]
    await runAgentLoop('system', limit === 350 ? [] : oldHistory, '当前任务', 'test-model', generate, callbacks, undefined, {
      initialRequestBudgeted: true, textInputBudget: { protocol: 'openai', limit },
    }, { tools: { get: name => name === tool.name ? tool : undefined, listAll: () => [tool] } })

    expect(execute).toHaveBeenCalledOnce()
    if (limit === 350) {
      expect(generate).toHaveBeenCalledOnce()
      expect(callbacks.onError).toHaveBeenCalledWith(expect.stringContaining(t('error.llmContextBudgetExceeded')))
    } else {
      expect(generate).toHaveBeenCalledTimes(2)
      const request = generate.mock.calls[1][0]
      expect(request.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
      expect(request[1].content).toBe('当前任务')
      expect(request[2].content).toContain('budget_write')
      expect(request[3].content).toContain('receipt-42')
      expect(callbacks.onError).not.toHaveBeenCalled()
    }
  })

  it('已按厂商预算规划的首轮保留完整历史', async () => {
    const history: LLMMessage[] = [
      { role: 'user', content: '上一轮的原文 '.repeat(4000) },
      { role: 'assistant', content: '上一轮答复' },
    ]
    const generate = vi.fn<(messages: LLMMessage[]) => Promise<string>>(async () => '完成')
    await runAgentLoop('system', history, '当前任务', 'test-model', generate, createCallbacks(), undefined, {
      modelContextWindow: 128_000,
      budgetPercent: 10,
      initialRequestBudgeted: true,
    })
    expect(generate.mock.calls[0][0]).toEqual([
      { role: 'system', content: 'system' }, ...history, { role: 'user', content: '当前任务' },
    ])
  })

  it('已规划的首轮被主进程拒绝时直接报告，避免重试时省掉受保护历史', async () => {
    const generate = vi.fn(async () => { throw new LLMRequestBudgetError('模型容量已变更') })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [
      { role: 'user', content: '保留的历史任务' }, { role: 'assistant', content: '保留的历史回执' },
    ], '当前任务', 'test-model', generate, callbacks, undefined, { initialRequestBudgeted: true })
    expect(generate).toHaveBeenCalledOnce()
    expect(callbacks.onError).toHaveBeenCalledWith(expect.stringContaining('模型容量已变更'))
  })

  it.each([
    { source: '本地预算', success: true }, { source: '本地预算', success: false },
    { source: '厂商超窗', success: true }, { source: '厂商超窗', success: false },
  ])('$source 拒绝后保留写入结果（成功 $success）和后续读取回执，只重试模型', async ({ source, success }) => {
    const execute = vi.fn(async () => ({ success, content: '写入回执 receipt-1' }))
    const tool = buildAgentTool({
      name: 'budget_test_write', description: '测试写入回执', source: 'builtin',
      inputSchema: { type: 'object', properties: {} }, isReadOnly: false, requiresConfirmation: false, execute,
    })
    const toolCall = '<tool_call>{"name":"budget_test_write","arguments":{}}</tool_call>'
    const read = buildAgentTool({
      name: 'budget_test_read', description: '测试读取回执', source: 'builtin', isReadOnly: true,
      inputSchema: { type: 'object', properties: {} }, requiresConfirmation: false,
      execute: vi.fn(async () => ({ success: true, content: '读取回执 receipt-2' })),
    })
    const readCall = '<tool_call>{"name":"budget_test_read","arguments":{}}</tool_call>'
    const requests: LLMMessage[][] = []
    const generate = vi.fn(async (messages: LLMMessage[]) => {
      requests.push([...messages])
      if (requests.length === 1) return toolCall
      if (requests.length === 2) return readCall
      if (requests.length === 3) {
        if (source === '厂商超窗') throw new Error('context_length_exceeded')
        throw new LLMRequestBudgetError('完整请求超出预算')
      }
      return '写入已确认'
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [{ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧答复' }],
      '当前写入任务', 'test-model', generate, callbacks, undefined,
      source === '厂商超窗' ? { textInputBudget: { protocol: 'openai', limit: 8192 } } : undefined, {
        tools: { get: name => [tool, read].find(tool => tool.name === name), listAll: () => [tool, read] },
      })
    expect(generate).toHaveBeenCalledTimes(4)
    expect(requests[2]).toHaveLength(8)
    expect(requests[3]).toEqual([
      { role: 'system', content: 'system' },
      { role: 'user', content: '当前写入任务' },
      { role: 'assistant', content: toolCall },
      { role: 'user', content: expect.stringContaining('receipt-1') },
      { role: 'assistant', content: readCall },
      { role: 'user', content: expect.stringContaining('receipt-2') },
    ])
    expect(execute).toHaveBeenCalledOnce()
    expect(read.execute).toHaveBeenCalledOnce()
    expect(callbacks.onDone).toHaveBeenCalledOnce()
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it('没有可移除的输入时透出本地预算错误，不重试也不截掉任务', async () => {
    const userMessage = 'source '.repeat(14000)
    const generate = vi.fn<(messages: LLMMessage[]) => Promise<string>>(async () => {
      throw new LLMRequestBudgetError('完整请求超出预算')
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [], userMessage, 'test-model', generate, callbacks)
    expect(generate).toHaveBeenCalledOnce()
    expect(generate.mock.calls[0][0].at(-1)?.content === userMessage).toBe(true)
    expect(callbacks.onError).toHaveBeenCalledOnce()
  })

  it('computeMessageBudget：窗口 32000 × 80% → 25600', () => {
    expect(computeMessageBudget(32_000)).toBe(25_600)
  })
  it('computeMessageBudget：窗口 131072 × 80% → 104857（默认上限 300K，不再被 64k 截断）', () => {
    expect(computeMessageBudget(131_072)).toBe(104_857)
  })
  it('computeMessageBudget：窗口 8000（小窗口）→ 默认 16000', () => {
    expect(computeMessageBudget(8_000)).toBe(16_000)
  })
  it('computeMessageBudget：undefined → 默认 16000', () => {
    expect(computeMessageBudget(undefined)).toBe(16_000)
  })
  it('computeMessageBudget：百分比可配（窗口 32000 × 50% → 16000）', () => {
    expect(computeMessageBudget(32_000, 50)).toBe(16_000)
  })
  it('上下文挡位（2026-10-17 百万上下文）：上限按窗口 300K/600K/1M 生效', () => {
    expect(computeMessageBudget(200_000, 90, 128_000)).toBe(128_000)   // 显式上限仍被尊重（既有调用方）
    expect(computeMessageBudget(100_000, 90, 128_000)).toBe(90_000)    // 90k < 128k，不触上限
    expect(computeMessageBudget(200_000, 90)).toBe(180_000)            // 缺省上限 = 最小挡位 300K
    expect(computeMessageBudget(32_000, 60, 32_000)).toBe(19_200)      // 弱档：60% 且显式上限 32k
    expect(computeMessageBudget(1_000_000, 80, 1_000_000)).toBe(800_000) // 1M 挡位：窗口×80%
    expect(computeMessageBudget(600_000, 80, 600_000)).toBe(480_000)     // 600K 挡位
    expect(computeMessageBudget(500_000, 80, 300_000)).toBe(300_000)     // 500K 窗口 → 落在 300K 挡位
  })
  it('isRecoverableError：英文上下文类 → true', () => {
    expect(isRecoverableError('This model\'s maximum context length is 32768 tokens')).toBe(true)
    expect(isRecoverableError('Request failed with status code 413')).toBe(true)
  })
  it('isRecoverableError：中文上下文类 → true', () => {
    expect(isRecoverableError('上下文长度超出限制')).toBe(true)
    expect(isRecoverableError('输入超过模型长度上限')).toBe(true)
  })
  it('isRecoverableError：非上下文错误 → false', () => {
    expect(isRecoverableError('Invalid API key provided')).toBe(false)
    expect(isRecoverableError('Connection refused')).toBe(false)
    expect(isRecoverableError('429 Too Many Requests')).toBe(false)
    expect(isRecoverableError('Error: API 调用失败 (401): context length exceeded')).toBe(false)
    expect(isRecoverableError('API call failed (429): token limit per minute exceeded')).toBe(false)
  })

  it('厂商超窗后按上一份实发输入收紧，每次重试都减少封套输入', async () => {
    const requests: LLMMessage[][] = []
    const generate = vi.fn(async (messages: LLMMessage[]) => {
      requests.push([...messages])
      throw new Error('context_length_exceeded')
    })
    const callbacks = createCallbacks()
    const history = Array.from({ length: 12 }, (_, turn) => [
      { role: 'user' as const, content: `旧任务 ${turn} ${'任务'.repeat(80)}` },
      { role: 'assistant' as const, content: `旧答复 ${turn} ${'答复'.repeat(80)}` },
    ]).flat()
    await runAgentLoop('系统保留指令', history, '本轮原始任务', 'test-model', generate, callbacks, undefined, {
      initialRequestBudgeted: true, textInputBudget: { protocol: 'openai', limit: 100_000 }, modelContextWindow: 128_000,
    })

    expect(generate).toHaveBeenCalledTimes(3)
    const sizes = requests.map(messages => new TextEncoder().encode(JSON.stringify({ messages })).byteLength)
    expect(sizes[1]).toBeLessThan(sizes[0])
    expect(sizes[2]).toBeLessThan(sizes[1])
    for (const messages of requests) {
      expect(messages[0]?.content).toBe('系统保留指令')
      expect(messages.filter(message => message.content === '本轮原始任务')).toHaveLength(1)
    }
    expect(callbacks.onError).toHaveBeenCalledOnce()
  })

  it('厂商已拒绝只含必要内容的请求时停止重试', async () => {
    const generate = vi.fn(async () => { throw new Error('context_length_exceeded') })
    const callbacks = createCallbacks()
    await runAgentLoop('必要系统指令', [], '本轮原始任务', 'test-model', generate, callbacks, undefined, {
      initialRequestBudgeted: true, textInputBudget: { protocol: 'openai', limit: 100_000 },
    })

    expect(generate).toHaveBeenCalledOnce()
    expect(callbacks.onError).toHaveBeenCalledOnce()
  })

  it('失败 1 次（上下文错误）→ 降档压缩重试成功，共调用 2 次', async () => {
    let calls = 0
    const generateFn = vi.fn(async (messages: LLMMessage[]): Promise<string> => {
      void messages
      calls++
      if (calls === 1) throw new Error('maximum context length exceeded')
      return '最终回复'
    })
    const callbacks = createCallbacks() // 复用既有辅助
    await runAgentLoop('system', [], '用户消息', 'test-model', generateFn, callbacks, undefined, { modelContextWindow: 32_000 })
    expect(generateFn).toHaveBeenCalledTimes(2)
    expect(callbacks.onError).not.toHaveBeenCalled()
    // 第二次调用的消息预算 ≤ 降档预算（min(28000/2=14000, 8000 下限)=14000）——断言第二次调用消息 token 总和 < 第一次
    const t1 = sumTokens(generateFn.mock.calls[0][0])
    const t2 = sumTokens(generateFn.mock.calls[1][0])
    expect(t2).toBeLessThanOrEqual(t1)
  })

  it('失败 2 次 → meta 消息注入后成功（调用 3 次，第 3 次含 resumeDirectly 文案）', async () => {
    let calls = 0
    const generateFn = vi.fn(async (messages: LLMMessage[]): Promise<string> => {
      void messages // 带参数类型仅供 mock.calls[2][0] 断言消息内容，此处不消费
      calls++
      if (calls <= 2) throw new Error('too many tokens')
      return '最终回复'
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [], '用户消息', 'test-model', generateFn, callbacks, undefined, { modelContextWindow: 32_000 })
    expect(generateFn).toHaveBeenCalledTimes(3)
    const third = generateFn.mock.calls[2][0]
    expect(third.some(m => m.role === 'user' && m.content.includes('请直接从上次中断处继续'))).toBe(true)
  })

  it('失败 3 次 → 熔断放行 onError（调用 3 次不再重试）', async () => {
    const generateFn = vi.fn(async (): Promise<string> => {
      throw new Error('context window exceeded')
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [], '用户消息', 'test-model', generateFn, callbacks, undefined, { modelContextWindow: 32_000 })
    expect(generateFn).toHaveBeenCalledTimes(3) // 初始 1 + 重试 2，第 3 次失败后熔断
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
  })

  it('非可恢复错误 → 直接放行，不重试', async () => {
    const generateFn = vi.fn(async (): Promise<string> => {
      throw new Error('Invalid API key')
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [], '用户消息', 'test-model', generateFn, callbacks, undefined, { modelContextWindow: 32_000 })
    expect(generateFn).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
  })

  it('压缩确定性：降档后保留序列与降档前尾部一致（不同预算前部一致）', async () => {
    // 超预算历史：4 对轮次，每条约 9600 tokens（启发式，空格分词），每对 ≈ 19200 → 总量 ≈ 76800
    // 两次压缩同一消息源（首次失败后 messages 未变化），预算 28000 vs 降档 14000：
    // 压缩按「从尾部向前保留最近轮次」决策，预算越低越早 break——保留集合是尾部连续子序列，
    // 即「前部（最近轮次 + 当前问题）保留一致」，不随预算变化而漂移（决策冻结）
    const bigUser = 'u '.repeat(8_000)
    const bigAsst = 'a '.repeat(8_000)
    const history: LLMMessage[] = [
      { role: 'user', content: bigUser },
      { role: 'assistant', content: bigAsst },
      { role: 'user', content: bigUser },
      { role: 'assistant', content: bigAsst },
      { role: 'user', content: bigUser },
      { role: 'assistant', content: bigAsst },
      { role: 'user', content: bigUser },
      { role: 'assistant', content: bigAsst },
    ]
    let calls = 0
    const messagesLog: LLMMessage[][] = []
    const generateFn = vi.fn(async (messages: LLMMessage[]): Promise<string> => {
      messagesLog.push([...messages]) // 浅拷贝（同 runLoopWithResponses 的 snapshot 约定）
      calls++
      if (calls === 1) throw new Error('context window exceeded')
      return '最终回复'
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', history, '当前问题：请继续', 'test-model', generateFn, callbacks, undefined, { modelContextWindow: 32_000 })

    expect(generateFn).toHaveBeenCalledTimes(2)
    expect(callbacks.onError).not.toHaveBeenCalled()
    const full = messagesLog[0] // 预算 28000 的压缩结果
    const degraded = messagesLog[1] // 降档 14000 的压缩结果
    // 低预算保留序列是降档前的尾部连续子序列（0 位 system 恒保留，比对时排除）
    expect(full.slice(1).slice(full.length - degraded.length)).toEqual(degraded.slice(1))
    // 降档确实丢弃了更早轮次（保留的消息更少）
    expect(degraded.length).toBeLessThan(full.length)
    // 当前问题（2a 无条件保留）两预算下逐字一致（预算内完整保留，未被预算差异截断）
    expect(degraded.at(-1)).toEqual(full.at(-1))
  })
})

describe('恢复阶梯边界（第 8 轮，final review 回归）', () => {
  // 短结果工具（不触发写盘引用）：前 7 轮返回 tool_call 消耗轮次，第 8 轮触发可恢复错误
  const NOOP_TOOL_NAME = 'noop_recovery_tool'

  beforeEach(() => {
    toolRegistry.register(
      buildAgentTool({
        name: NOOP_TOOL_NAME,
        description: 'noop recovery tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: 'ok' }),
      }),
    )
  })

  afterEach(() => {
    toolRegistry.unregister(NOOP_TOOL_NAME)
  })

  it('第 8 步可恢复失败 → 错误透传 onError，不误报 maxStepsReached 且不吞错', async () => {
    let calls = 0
    const generateFn = vi.fn(async (): Promise<string> => {
      calls++
      if (calls === 8) throw new Error('maximum context length exceeded')
      return `<tool_call>{"name":"${NOOP_TOOL_NAME}","arguments":{"cursor":${calls}}}</tool_call>`
    })
    const callbacks = createCallbacks()
    await runAgentLoop('system', [], '用户消息', 'test-model', generateFn, callbacks, undefined, { modelContextWindow: 32_000, turn: createTurn(8, 8) })
    expect(generateFn).toHaveBeenCalledTimes(8) // 前 7 步工具循环 + 第 8 步失败调用（不得第 9 次）
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onDone).not.toHaveBeenCalled() // 错误不得被 maxStepsReached 路径吞掉
  })
})

describe('工具分批并发（M1，对齐 CC toolOrchestration.ts）', () => {
  /** 工具执行事件流（start/end 同步记录——并发断言不依赖墙钟完成时刻） */
  interface M1Event { kind: 'start' | 'end'; name: string }
  let events: M1Event[]
  const createdTools: string[] = []

  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

  /** 延迟型工具 execute 工厂：start/end 入事件流，可选延时后抛错（模拟并行批内失败隔离） */
  function trackedExecute(name: string, delayMs: number, failAfterMs?: number): () => Promise<{ success: boolean; content: string }> {
    return async () => {
      events.push({ kind: 'start', name })
      if (failAfterMs !== undefined) {
        await sleep(failAfterMs)
        events.push({ kind: 'end', name })
        throw new Error('boom: simulated tool failure')
      }
      await sleep(delayMs)
      events.push({ kind: 'end', name })
      return { success: true, content: `result:${name}` }
    }
  }

  /** 注册只读测试工具（conf=false → isReadOnly=true，同真实只读工具标注语义） */
  function registerReadTool(name: string, delayMs: number, failAfterMs?: number): void {
    toolRegistry.register(
      buildAgentTool({
        name,
        description: 'm1 read tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: trackedExecute(name, delayMs, failAfterMs),
      }),
    )
    createdTools.push(name)
  }

  /** 注册写测试工具（isReadOnly=false 显式；confirm=true 模拟真实写工具确认交互） */
  function registerWriteTool(name: string, delayMs: number, opts?: { confirm?: boolean }): void {
    toolRegistry.register(
      buildAgentTool({
        name,
        description: 'm1 write tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: opts?.confirm ?? false,
        isReadOnly: false,
        execute: trackedExecute(name, delayMs),
      }),
    )
    createdTools.push(name)
  }

  beforeEach(() => {
    events = []
  })

  afterEach(() => {
    for (const name of createdTools.splice(0)) toolRegistry.unregister(name)
  })

  /** 事件流并发峰：start +1 / end -1 的最大活跃数（可按工具名过滤） */
  function peakConcurrency(names?: string[]): number {
    let active = 0
    let peak = 0
    for (const ev of events) {
      if (names && !names.includes(ev.name)) continue
      if (ev.kind === 'start') active++
      else active--
      if (active > peak) peak = active
    }
    return peak
  }

  /** 事件流中指定工具的 start/end 下标（occurrence 次命中） */
  function eventIndex(name: string, kind: 'start' | 'end', occurrence = 0): number {
    let seen = 0
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]
      if (ev.name === name && ev.kind === kind) {
        if (seen === occurrence) return i
        seen++
      }
    }
    return -1
  }

  /** 组装一条含多个 tool_call 的 LLM 首轮回复 */
  function callsLine(names: string[]): string {
    return names.map(n => `<tool_call>{"name":"${n}","arguments":{}}</tool_call>`).join('\n')
  }

  /** 同 runLoopWithResponses 语义的本地 runner，允许覆写确认回调（createCallbacks 默认拒绝） */
  function runWithOverrides(
    responses: string[],
    overrides?: Partial<ReturnType<typeof createCallbacks>>,
  ): Promise<{ messagesLog: LLMMessage[][]; callbacks: ReturnType<typeof createCallbacks> }> {
    const messagesLog: LLMMessage[][] = []
    const generateFn = vi.fn((messages: LLMMessage[]): Promise<string> => {
      messagesLog.push([...messages])
      return Promise.resolve(responses.shift() ?? '')
    })
    const callbacks = { ...createCallbacks(), ...overrides }
    return runAgentLoop('system prompt', [], '测试用户消息', 'test-model', generateFn, callbacks).then(() => ({
      messagesLog,
      callbacks,
    }))
  }

  it('M3: an unsafe read forms a serial barrier despite being read-only', async () => {
    registerReadTool('m3_safe_a', 10)
    registerReadTool('m3_unsafe', 10)
    registerReadTool('m3_safe_b', 10)
    toolRegistry.get('m3_unsafe')!.isConcurrencySafe = false
    await runLoopWithResponses([callsLine(['m3_safe_a', 'm3_unsafe', 'm3_safe_b']), 'done'])
    expect(peakConcurrency()).toBe(1)
    expect(eventIndex('m3_safe_a', 'end')).toBeLessThan(eventIndex('m3_unsafe', 'start'))
    expect(eventIndex('m3_unsafe', 'end')).toBeLessThan(eventIndex('m3_safe_b', 'start'))
  })

  it('M3: destructive flags cannot bypass approval even on a malformed registered tool', async () => {
    registerReadTool('m3_destructive', 1)
    Object.assign(toolRegistry.get('m3_destructive')!, { isDestructive: true, requiresConfirmation: false })
    const { callbacks } = await runLoopWithResponses([callsLine(['m3_destructive']), 'done'])
    expect(callbacks.onToolCallConfirmRequired).toHaveBeenCalledTimes(1)
    expect(eventIndex('m3_destructive', 'start')).toBe(-1)
  })

  it('连续只读工具并行执行（并发峰 = 批内工具数，非串行 1）', async () => {
    registerReadTool('m1_ro_a', 25)
    registerReadTool('m1_ro_b', 25)
    registerReadTool('m1_ro_c', 25)
    const { messagesLog, callbacks } = await runLoopWithResponses([callsLine(['m1_ro_a', 'm1_ro_b', 'm1_ro_c']), '最终回复'])
    expect(peakConcurrency()).toBe(3) // 串行实现该值为 1
    // 末工具 start 先于首工具 end → 确为并发执行（事件序断言）
    expect(eventIndex('m1_ro_c', 'start')).toBeLessThan(eventIndex('m1_ro_a', 'end'))
    expect(callbacks.onToolCallComplete).toHaveBeenCalledTimes(3)
    const observation = lastUserMessage(messagesLog, 1)
    for (const name of ['m1_ro_a', 'm1_ro_b', 'm1_ro_c']) {
      expect(observation).toContain(`<tool_result name="${name}">`)
      expect(observation).toContain(`result:${name}`)
    }
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it('只读批默认上限 8：12 个只读分两批，第二批须等首批全部完成', async () => {
    for (let i = 1; i <= 12; i++) registerReadTool(`m1_cap_${i}`, 20)
    const names = Array.from({ length: 12 }, (_, i) => `m1_cap_${i + 1}`)
    const { messagesLog } = await runLoopWithResponses([callsLine(names), '最终回复'])
    expect(peakConcurrency()).toBe(8) // 并发峰恰为默认上限
    // 结构性断言（不依赖计时精度）：第 11/12 个工具的 start 必晚于首批 8 个全部 end
    for (const late of ['m1_cap_11', 'm1_cap_12']) {
      const lateStart = eventIndex(late, 'start')
      for (let i = 1; i <= 8; i++) {
        expect(eventIndex(`m1_cap_${i}`, 'end')).toBeLessThan(lateStart)
      }
    }
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain('<tool_result name="m1_cap_12">') // 全部工具均已注入
  })

  it('写工具逐个串行：互不并行且依次执行', async () => {
    registerWriteTool('m1_wr_1', 20)
    registerWriteTool('m1_wr_2', 20)
    const { callbacks } = await runLoopWithResponses([callsLine(['m1_wr_1', 'm1_wr_2']), '最终回复'])
    expect(peakConcurrency()).toBe(1) // 写工具绝不并行
    expect(eventIndex('m1_wr_1', 'end')).toBeLessThan(eventIndex('m1_wr_2', 'start'))
    expect(callbacks.onToolCallComplete).toHaveBeenCalledTimes(2)
  })

  it('混合批：只读批并行、写工具串行且只读批不越过写工具', async () => {
    registerReadTool('m1_mix_r1', 15)
    registerReadTool('m1_mix_r2', 15)
    registerWriteTool('m1_mix_w', 25)
    registerReadTool('m1_mix_r3', 15)
    registerReadTool('m1_mix_r4', 15)
    const { messagesLog } = await runLoopWithResponses([
      callsLine(['m1_mix_r1', 'm1_mix_r2', 'm1_mix_w', 'm1_mix_r3', 'm1_mix_r4']),
      '最终回复',
    ])
    // 写工具自身执行期间活跃 = 1（不与任何只读并行）
    expect(peakConcurrency(['m1_mix_w'])).toBe(1)
    // 写前只读段（r1/r2）与写后只读段（r3/r4）各自并行
    expect(peakConcurrency(['m1_mix_r1', 'm1_mix_r2'])).toBe(2)
    expect(peakConcurrency(['m1_mix_r3', 'm1_mix_r4'])).toBe(2)
    // 分界：写前只读批完成 → 写 → 写后只读批才开始
    expect(eventIndex('m1_mix_r1', 'end')).toBeLessThan(eventIndex('m1_mix_w', 'start'))
    expect(eventIndex('m1_mix_r2', 'end')).toBeLessThan(eventIndex('m1_mix_w', 'start'))
    expect(eventIndex('m1_mix_w', 'end')).toBeLessThan(eventIndex('m1_mix_r3', 'start'))
    expect(eventIndex('m1_mix_w', 'end')).toBeLessThan(eventIndex('m1_mix_r4', 'start'))
    // 观察顺序 = tool_call 顺序（r1 < r2 < w < r3 < r4）
    const observation = lastUserMessage(messagesLog, 1)
    const pos = (n: string) => observation.indexOf(`<tool_result name="${n}">`)
    for (const n of ['m1_mix_r1', 'm1_mix_r2', 'm1_mix_w', 'm1_mix_r3', 'm1_mix_r4']) {
      expect(pos(n)).toBeGreaterThan(-1)
    }
    expect(pos('m1_mix_r1')).toBeLessThan(pos('m1_mix_r2'))
    expect(pos('m1_mix_r2')).toBeLessThan(pos('m1_mix_w'))
    expect(pos('m1_mix_w')).toBeLessThan(pos('m1_mix_r3'))
    expect(pos('m1_mix_r3')).toBeLessThan(pos('m1_mix_r4'))
  })

  it('并行批单工具失败不影响同批其他工具（失败隔离 + 错误 observation 注入）', async () => {
    registerReadTool('m1_fail_ok1', 20)
    registerReadTool('m1_fail_boom', 0, 5) // 5ms 后抛错
    registerReadTool('m1_fail_ok2', 20)
    const { messagesLog, callbacks } = await runLoopWithResponses([
      callsLine(['m1_fail_ok1', 'm1_fail_boom', 'm1_fail_ok2']),
      '最终回复',
    ])
    // 三个工具都实际执行（boom 执行到半途抛错），循环正常进入下一轮
    expect(callbacks.onToolCallComplete).toHaveBeenCalledTimes(3)
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain('result:m1_fail_ok1')
    expect(observation).toContain('result:m1_fail_ok2')
    // 失败项注入 error observation（sanitize 后错误文本）
    expect(observation).toContain('<tool_result name="m1_fail_boom" error="true">')
    expect(observation).toContain('boom: simulated tool failure')
    // 观察顺序仍 = tool_call 顺序（ok1 < boom < ok2）
    const pos = (s: string) => observation.indexOf(s)
    expect(pos('<tool_result name="m1_fail_ok1">')).toBeLessThan(pos('<tool_result name="m1_fail_boom"'))
    expect(pos('<tool_result name="m1_fail_boom"')).toBeLessThan(pos('<tool_result name="m1_fail_ok2">'))
    // 引擎整体不 onError：工具级失败属正常 observation 注入路径
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(callbacks.onDone).toHaveBeenCalled()
  })

  it('并行完成顺序与注入顺序无关：观察按 tool_call 出现顺序拼接', async () => {
    registerReadTool('m1_seq_1', 15)
    registerReadTool('m1_seq_2', 60) // 最慢者居中——若按完成顺序拼接必乱序
    registerReadTool('m1_seq_3', 15)
    const { messagesLog } = await runLoopWithResponses([callsLine(['m1_seq_1', 'm1_seq_2', 'm1_seq_3']), '最终回复'])
    const observation = lastUserMessage(messagesLog, 1)
    const pos = (s: string) => observation.indexOf(s)
    expect(pos('result:m1_seq_1')).toBeGreaterThan(-1)
    expect(pos('result:m1_seq_1')).toBeLessThan(pos('result:m1_seq_2'))
    expect(pos('result:m1_seq_2')).toBeLessThan(pos('result:m1_seq_3'))
  })

  it('需确认写工具：确认交互先于执行、不与只读并行，确认后照常执行', async () => {
    registerReadTool('m1_cf_r1', 15)
    registerWriteTool('m1_cf_w', 15, { confirm: true })
    registerReadTool('m1_cf_r2', 15)
    // 引擎回调传递同一可变对象引用（后续 mutate），须在回调触发时快照状态
    const confirmStatuses: string[] = []
    const confirmSpy = vi.fn(async (tc: { status: string }) => {
      confirmStatuses.push(tc.status)
      return true
    })
    const { messagesLog, callbacks } = await runWithOverrides(
      [callsLine(['m1_cf_r1', 'm1_cf_w', 'm1_cf_r2']), '最终回复'],
      { onToolCallConfirmRequired: confirmSpy },
    )
    // 确认只对写工具发起一次（只读工具不触发确认），发起时状态为 waiting_confirm
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(confirmStatuses).toEqual(['waiting_confirm'])
    // 确认后写工具照常执行（trackedExecute 记录到事件）
    expect(eventIndex('m1_cf_w', 'start')).toBeGreaterThan(-1)
    // 串行边界：r1 完成 → w 确认+执行 → r2
    expect(eventIndex('m1_cf_r1', 'end')).toBeLessThan(eventIndex('m1_cf_w', 'start'))
    expect(eventIndex('m1_cf_w', 'end')).toBeLessThan(eventIndex('m1_cf_r2', 'start'))
    expect(peakConcurrency(['m1_cf_w'])).toBe(1)
    // 写工具 completed 且观察含结果
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain('result:m1_cf_w')
    const completes = callbacks.onToolCallComplete.mock.calls.map(c => c[0] as { toolName: string; status: string })
    expect(completes).toContainEqual(expect.objectContaining({ toolName: 'm1_cf_w', status: 'completed' }))
  })

  it('需确认工具被拒绝：不执行、注入拒绝 observation，后续工具不受影响（观察顺序保持）', async () => {
    registerWriteTool('m1_rej_w', 15, { confirm: true })
    registerReadTool('m1_rej_r', 15)
    // createCallbacks 默认 confirm=false → 拒绝
    const { messagesLog, callbacks } = await runLoopWithResponses([callsLine(['m1_rej_w', 'm1_rej_r']), '最终回复'])
    // 写工具从未执行（无 start/end 事件）
    expect(eventIndex('m1_rej_w', 'start')).toBe(-1)
    expect(callbacks.onToolCallComplete).toHaveBeenCalledTimes(2) // 拒绝也 complete（failed）
    const observation = lastUserMessage(messagesLog, 1)
    const pos = (s: string) => observation.indexOf(s)
    // 拒绝项 error observation 位于其原始槽位（在只读之前）
    expect(observation).toContain('<tool_result name="m1_rej_w" error="true">')
    expect(pos('<tool_result name="m1_rej_w" error="true">')).toBeLessThan(pos('<tool_result name="m1_rej_r">'))
    expect(observation).toContain('result:m1_rej_r') // 后续只读照常执行
  })

  it('单工具路径行为兼容（现状回归）：回调形态与 observation 注入不变', async () => {
    registerReadTool('m1_solo', 5)
    const { messagesLog, callbacks } = await runLoopWithResponses([callsLine(['m1_solo']), '最终回复'])
    // 无确认；start/complete 各一次（回调传同一可变引用——只断言触发次数与工具名）
    expect(callbacks.onToolCallConfirmRequired).not.toHaveBeenCalled()
    expect(callbacks.onToolCallStart).toHaveBeenCalledTimes(1)
    expect((callbacks.onToolCallStart.mock.calls[0][0] as { toolName: string }).toolName).toBe('m1_solo')
    const completes = callbacks.onToolCallComplete.mock.calls.map(c => c[0] as { toolName: string; status: string })
    expect(completes).toEqual([expect.objectContaining({ toolName: 'm1_solo', status: 'completed' })])
    // 观察注入形态与串行现状逐字一致
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain(`<tool_result name="m1_solo">\nresult:m1_solo\n</tool_result>`)
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(callbacks.onDone).toHaveBeenCalled()
  })
})

describe('正文与工具调用交错元数据（contentOffset，2026-10-17）', () => {
  const layoutTools: string[] = []

  /** 注册只读测试工具（回显成功结果；执行不触碰 IPC） */
  function registerLayoutTool(name: string): void {
    toolRegistry.register(
      buildAgentTool({
        name,
        description: 'layout test read tool',
        source: 'builtin',
        inputSchema: { type: 'object', properties: {} },
        requiresConfirmation: false,
        execute: async () => ({ success: true, content: `${name}: ok` }),
      }),
    )
    layoutTools.push(name)
  }

  const call = (name: string): string => `<tool_call>{"name":"${name}","arguments":{}}</tool_call>`

  afterEach(() => {
    for (const name of layoutTools.splice(0)) toolRegistry.unregister(name)
  })

  it('一轮多个调用 offset 相同；跨轮单调不减且等于当轮正文累计长度', async () => {
    const round1Text = '先读取两个文件。'
    const round2Text = '再写入结果。'
    registerLayoutTool('layout_ro_a')
    registerLayoutTool('layout_ro_b')
    registerLayoutTool('layout_ro_c')
    const { callbacks } = await runLoopWithResponses([
      `${round1Text}\n${call('layout_ro_a')}\n${call('layout_ro_b')}`,
      `${round2Text}\n${call('layout_ro_c')}`,
      '全部完成。',
    ])

    // 工具按解析顺序全部落到同一扁平数组（渲染层再按 offset 分批）
    const doneCalls = callbacks.onDone.mock.calls[0][1] as ToolCallInfo[]
    expect(doneCalls.map(tc => tc.toolName)).toEqual(['layout_ro_a', 'layout_ro_b', 'layout_ro_c'])
    const offsets = doneCalls.map(tc => tc.contentOffset)
    // 同轮相同；跨轮 = 当轮正文累计长度（第一轮开头 = round1Text 长度，第二轮 = 两者之和）
    expect(offsets).toEqual([
      round1Text.length,
      round1Text.length,
      round1Text.length + round2Text.length,
    ])
    // 单调不减（渲染层按此排序分批）
    expect(offsets[0]!).toBeLessThanOrEqual(offsets[1]!)
    expect(offsets[1]!).toBeLessThanOrEqual(offsets[2]!)
    // offset 语义 = 调用发生前已生成的正文累计长度：onDone 全文在此切开的正是当轮正文
    const fullText = callbacks.onDone.mock.calls[0][0] as string
    expect(fullText.slice(0, offsets[0])).toBe(round1Text)
    expect(fullText.slice(offsets[0], offsets[2])).toBe(round2Text)
  })

  it('流式路径同口径：onToolCallStart/onToolCallComplete 回调里已带 contentOffset', async () => {
    const round1Text = '我先查一下。'
    registerLayoutTool('layout_ro_live')
    const { callbacks } = await runLoopWithResponses([
      `${round1Text}\n${call('layout_ro_live')}`,
      '查完了。',
    ])
    // onToolCallStart 先于执行发出（UI 流式期间即可交错），此时 contentOffset 已就位
    const started = callbacks.onToolCallStart.mock.calls[0][0] as ToolCallInfo
    expect(started.contentOffset).toBe(round1Text.length)
    // complete 回调沿用同一对象引用，offset 不丢失
    const completed = callbacks.onToolCallComplete.mock.calls[0][0] as ToolCallInfo
    expect(completed.contentOffset).toBe(round1Text.length)
  })

  it('无工具调用的普通回复不产生 offset 元数据（toolCalls 为空）', async () => {
    const { callbacks } = await runLoopWithResponses(['纯文本回复。'])
    expect(callbacks.onDone.mock.calls[0][1]).toEqual([])
  })
})

describe('委派白名单（C 档第二轮 T1）', () => {
  const READ = 'agent_test_read'
  const WRITE = 'agent_test_write'
  const reg = (name: string): void => {
    toolRegistry.register(buildAgentTool({
      name,
      description: `test ${name}`,
      source: 'builtin',
      inputSchema: { type: 'object', properties: {} },
      requiresConfirmation: false,
      execute: async () => ({ success: true, content: `${name}: ok` }),
    }))
  }
  const statusesOf = (callbacks: ReturnType<typeof createCallbacks>): string[] =>
    callbacks.onToolCallComplete.mock.calls.map(c => `${(c[0] as ToolCallInfo).toolName}:${(c[0] as ToolCallInfo).status}`)

  beforeEach(() => { reg(READ); reg(WRITE) })
  afterEach(() => { toolRegistry.unregister(READ); toolRegistry.unregister(WRITE) })

  it('白名单外的工具不执行（fail-closed），观察文案点名原因并给出可用集合', async () => {
    const { messagesLog, callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${WRITE}","arguments":{}}</tool_call>`,
      'done',
    ], undefined, { allowedTools: [READ] })

    expect(statusesOf(callbacks)).toContain(`${WRITE}:failed`)
    const observation = lastUserMessage(messagesLog, 1)
    expect(observation).toContain(t('engine.toolNotDelegated').split('{name}')[0])   // 文案对得上
    // 可用集合里只应出现白名单内的工具（被拒的工具名只会出现在 {name} 处，不出现在 {tools}）
    const availableMarker = t('engine.toolNotDelegated').split('{name}')[1].split('{tools}')[0]
    const available = observation.split(availableMarker)[1] ?? ''
    expect(available).toContain(READ)
    expect(available).not.toContain(WRITE)
  })

  it('白名单内的工具照常执行', async () => {
    const { callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${READ}","arguments":{}}</tool_call>`,
      'done',
    ], undefined, { allowedTools: [READ] })
    expect(statusesOf(callbacks)).toContain(`${READ}:completed`)
  })

  it('缺省 allowedTools：行为与现状一致（不在名单概念内的工具照常执行）', async () => {
    const { callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${WRITE}","arguments":{}}</tool_call>`,
      'done',
    ])
    expect(statusesOf(callbacks)).toContain(`${WRITE}:completed`)
  })
})

describe('工具级超时覆盖（C 档第二轮 C1 修复）', () => {
  const SLOW = 'agent_test_slow'
  const reg = (name: string, ms: number, timeoutMs?: number): void => {
    toolRegistry.register(buildAgentTool({
      name,
      description: `slow ${name}`,
      source: 'builtin',
      inputSchema: { type: 'object', properties: {} },
      requiresConfirmation: false,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      execute: async () => { await new Promise(r => setTimeout(r, ms)); return { success: true, content: 'done' } },
    }))
  }
  const statusesOf = (callbacks: ReturnType<typeof createCallbacks>): string[] =>
    callbacks.onToolCallComplete.mock.calls.map(c => `${(c[0] as ToolCallInfo).toolName}:${(c[0] as ToolCallInfo).status}`)

  afterEach(() => { toolRegistry.unregister(SLOW) })

  it('工具声明 timeoutMs 时按它判超时（不再吃全局 30s）——长任务不被腰斩', async () => {
    reg(SLOW, 60, 200)     // 执行 60ms < 自定义 200ms → 完成
    const { callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${SLOW}","arguments":{}}</tool_call>`,
      'done',
    ])
    expect(statusesOf(callbacks)).toContain(`${SLOW}:completed`)
  })

  it('工具声明的 timeoutMs 确实生效（更短即超时）', async () => {
    reg(SLOW, 80, 20)      // 执行 80ms > 自定义 20ms → 超时失败
    const { callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${SLOW}","arguments":{}}</tool_call>`,
      'done',
    ])
    expect(statusesOf(callbacks)).toContain(`${SLOW}:failed`)
  })

  it('未声明 timeoutMs 的工具沿用全局默认（行为不变）', async () => {
    reg(SLOW, 10)
    const { callbacks } = await runLoopWithResponses([
      `<tool_call>{"name":"${SLOW}","arguments":{}}</tool_call>`,
      'done',
    ])
    expect(statusesOf(callbacks)).toContain(`${SLOW}:completed`)
  })
})
