import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../../shared/agent-conversation'
import { parseCompactArgs, planClosedCompactionRange, selectClosedCompactionBatch } from './compact-command'

const message = (id: string, role: AgentMessage['role'], flags: Partial<AgentMessage> = {}): AgentMessage =>
  ({ id, role, content: id, createdAt: 0, ...flags })
const turn = (id: number) => [message(`u${id}`, 'user'), message(`a${id}`, 'assistant')]

describe('/compact 参数', () => {
  it('解析提交、预览、焦点和独立目标，并允许恢复指定检查点', () => {
    expect(parseCompactArgs('')).toEqual({ mode: 'commit' })
    expect(parseCompactArgs('--preview --focus "人物设定 与决策" --target 6000'))
      .toEqual({ mode: 'preview', focus: '人物设定 与决策', target: 6000 })
    expect(parseCompactArgs('--restore 880c3f9a-4d44-4e1d-a49a-48cf421b82ac'))
      .toEqual({ mode: 'restore', checkpointId: '880c3f9a-4d44-4e1d-a49a-48cf421b82ac' })
  })

  it.each(['--x', '--target 0', '--target 1e2', '--target 999999999999999999999', '--focus "未结束',
    '--focus "空"oops', '--preview --preview', '--restore abc --preview', '--restore --preview', '--preview --restore', '--focus ""', '--target --preview',
    '--focus "' + '字'.repeat(1001) + '"'])('拒绝无效参数 %s', input => {
    expect(parseCompactArgs(input)).toBeNull()
  })
})

describe('/compact 的闭合历史', () => {
  it('保留最近两个完整回合和仍在生成的回合，系统消息原位保留', () => {
    const system = message('system', 'system')
    const active = [message('u4', 'user'), message('a4', 'assistant', { streaming: true })]
    const history = [system, ...turn(1), ...turn(2), ...turn(3), ...active]
    expect(selectClosedCompactionBatch(history)).toMatchObject({
      batch: turn(1),
      rest: [system, ...turn(2), ...turn(3), ...active],
    })
  })

  it('未完成的工具回合是边界，即使后面又有闭合回合也不能跨越', () => {
    const incomplete = [message('u2', 'user'), message('a2', 'assistant', {
      toolCalls: [{ id: 'tool', toolName: 'write_file', arguments: {}, status: 'waiting_confirm' }],
    })]
    const history = [...turn(1), ...incomplete, ...turn(3), ...turn(4), ...turn(5)]
    expect(selectClosedCompactionBatch(history)).toMatchObject({
      batch: turn(1),
      rest: [...incomplete, ...turn(3), ...turn(4), ...turn(5)],
    })
    expect(selectClosedCompactionBatch([...turn(1), ...turn(2)]).batch).toHaveLength(0)
  })

  it('目标已经达到后不再移动更多旧回合', () => {
    const history = [...turn(1), ...turn(2), ...turn(3), ...turn(4)]
    expect(selectClosedCompactionBatch(history, messages => messages[0].id === 'u1')).toMatchObject({
      batch: turn(1),
      rest: [...turn(2), ...turn(3), ...turn(4)],
    })
  })

  it('空闲候选记录闭合范围，新请求仍按最新预算选取，并保留刚加入的回合', () => {
    const history = [...turn(1), ...turn(2), ...turn(3), ...turn(4)]
    const range = planClosedCompactionRange(history)
    const next = [...history, message('u5', 'user'), message('a5', 'assistant', { streaming: true })]
    const canTake = (messages: AgentMessage[]) => messages[0].id === 'u1'
    expect(selectClosedCompactionBatch(next, canTake, range)).toEqual(selectClosedCompactionBatch(next, canTake))
    expect(selectClosedCompactionBatch(next, canTake, range).rest).toEqual(next.slice(2))
  })
})
