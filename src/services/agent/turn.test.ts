import { expect, it, vi } from 'vitest'
import { runAgentLoop, type AgentEngineCallbacks } from './agent-engine'
import { sanitizeAgentMessage } from './conversation-recovery'
import { buildAgentTool } from './tool-registry'
import { createTurn, verified, type TurnReceipt } from './turn'

const call = (cursor: number, name = 'read') => '<tool_call>' + JSON.stringify({ name, arguments: { cursor } }) + '</tool_call>'
function replay(responses: string[], turn = createTurn(), task = '查资料', abort = new AbortController()) {
  const receipts: TurnReceipt[] = []
  const checkpoints: TurnReceipt[] = []
  const callbacks: AgentEngineCallbacks = {
    onLateWrite: vi.fn(), onTurn: r => receipts.push(r), onCheckpoint: r => { checkpoints.push(r) },
    onProgress: vi.fn(), onTextChunk: vi.fn(), onToolCallStart: vi.fn(), onToolCallComplete: vi.fn(),
    onToolCallConfirmRequired: async () => false, onDone: vi.fn(), onError: vi.fn(),
  }
  let active = 0
  let peak = 0
  const write = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 40))
    return { success: true, content: 'late' }
  })
  const tools = ['read', 'write', 'confirm'].map(name => buildAgentTool({
    name, source: 'builtin', description: name, inputSchema: { type: 'object', properties: {} },
    requiresConfirmation: name === 'confirm', isReadOnly: name === 'read', timeoutMs: name === 'write' ? 5 : 500,
    execute: name === 'read' ? async args => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      return { success: true, content: String(args.cursor) }
    } : write,
  }))
  const generate = vi.fn(async () => responses.shift() ?? '')
  const done = runAgentLoop('system', [], task, 'test', generate, callbacks, abort.signal, { turn },
    { tools: { get: name => tools.find(t => t.name === name), listAll: () => tools } })
  return { done, callbacks, receipts, checkpoints, generate, write, peak: () => peak }
}

it.each([1, 8, 12])('18 个读取共享 %i 个执行槽', async width => {
  const r = replay([Array.from({ length: 18 }, (_, i) => call(i)).join('\n'), '答复'], createTurn(width))
  await r.done
  expect(r.peak()).toBe(width)
  expect(r.receipts).toEqual([expect.objectContaining({ reason: 'completed', steps: 2, successful: 18 })])
})

it('一次请求依次读取 25 个游标，三处分段均保留请求身份', async () => {
  const r = replay([...Array.from({ length: 25 }, (_, i) => call(i)), '最终产物'])
  await r.done
  expect(r.receipts[0]).toMatchObject({ reason: 'completed', steps: 26, successful: 25 })
  expect(r.checkpoints.map(c => c.steps)).toEqual([8, 16, 24])
  expect(new Set([...r.receipts, ...r.checkpoints].map(c => c.requestId)).size).toBe(1)
})

it('显式预算与关闭续行分别暂停，无虚假完成进度', async () => {
  for (const turn of [createTurn(1, 3), createTurn(1, undefined, false)]) {
    const r = replay(Array.from({ length: 9 }, (_, i) => call(i)), turn)
    await r.done
    expect(r.receipts[0].reason).toBe(turn.autoContinue ? 'budget' : 'paused')
    expect(r.generate).toHaveBeenCalledTimes(turn.limit ?? 8)
    expect(r.callbacks.onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: 'done' }))
  }
})

it('当前步空响应、重复读取、拒绝、缺少交付与解析失败均不算完成', async () => {
  for (const [responses, task, reason] of [
    [['已开始' + call(0), ''], '读', 'empty'],
    [[call(0), call(0)], '读', 'stalled'],
    [[call(1, 'confirm'), '好'], '改', 'denied'],
    [[call(1), call(2), '已完成', '已完成'], '修改文件', 'stalled'],
    [Array(3).fill('<tool_call>{bad}</tool_call>'), '读', 'parseError'],
  ] as const) {
    const r = replay([...responses], undefined, task)
    await r.done
    expect(r.receipts.map(v => v.reason)).toEqual([reason])
  }
})

it('写入超时等待核对，迟到成功和后续调用不再触发写入', async () => {
  const r = replay([call(1, 'write') + call(2, 'write'), call(1, 'write')])
  await r.done
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(r.callbacks.onLateWrite).toHaveBeenCalledWith(r.receipts[0].operation, expect.objectContaining({ success: true }))
  const restored = sanitizeAgentMessage({ id: 'a', role: 'assistant', content: '', streaming: true, createdAt: Date.now(),
    turn: JSON.parse(JSON.stringify(r.checkpoints[0])) })
  expect(restored).toMatchObject({ streaming: false, turn: { reason: 'checkWrite', operation: r.receipts[0].operation } })
  expect(r.write).toHaveBeenCalledOnce()
  expect(r.generate).toHaveBeenCalledOnce()
  expect(r.receipts.map(c => c.reason)).toEqual(['checkWrite'])
})

it('取消后不再发起模型调用', async () => {
  const abort = new AbortController()
  const r = replay([call(1), 'done'], undefined, '读', abort)
  abort.abort()
  await r.done
  expect(r.generate).toHaveBeenCalledOnce()
  expect(r.receipts[0].reason).toBe('cancelled')
})

it('修改两处并展示差异必须同时核对操作、目标和前后文本', () => {
  const request = '修改文件“第三章.md”，修改两处不一致并给我差异'
  const edits = ['甲', '乙'].map(id => ({ id, status: 'completed' as const, toolName: 'edit_file', changedTarget: '第三章.md',
    arguments: { old_string: id, new_string: id + '改' } }))
  const diff = '甲 → 甲改，乙 → 乙改'
  expect(verified('write', [], edits.slice(0, 1), request, diff)).toBe(false)
  expect(verified('write', [], edits, request, '改好了')).toBe(false)
  expect(verified('write', [], edits, request.replace('第三', '第四'), diff)).toBe(false)
  expect(verified('write', [], edits, request, diff)).toBe(true)
})
