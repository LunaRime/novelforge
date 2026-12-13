import { expect, it } from 'vitest'
import type { ModelProfile } from '../shared/ipc-channels'
import type { TavernTable } from '../shared/tavern'
import { tavernRequest } from './tavern'
import { nextSeat } from '../shared/tavern'

const model: ModelProfile = { id: 'm', provider: 'openai', protocol: 'openai', name: 'test', modelName: 'test',
  baseUrl: '', maxTokens: 512, contextWindow: 8192, purposes: ['generation'] }
const context = { name: '船主', tone: ['冷静'], evidence: '桥已断', sourceHash: 'local-only' }
const turn = { id: 'turn', seq: 1, kind: 'speech', text: '前一轮', reply: '还没到。', speaker: '老周', taskId: 'task',
  sourceHash: context.sourceHash, status: 'answered', modelId: 'm' } as const
const table: TavernTable = { id: 'table', place: '码头', author: '信使', goal: '导演秘密', chapter: 28,
  name: '老周', storyBranchId: 'main', characterUid: 'captain', conversationId: 'history-only', revision: 3,
  budget: 10, closed: false, calls: 2, turns: [turn, { ...turn, id: 'second', seq: 2, text: '开船吗？', reply: null, status: 'pending' }] }

it('轮转沿原座次跳过离场者，耳语不改变公开发言顺序', () => {
  const send = { type: 'send', id: table.id, revision: 0, kind: 'speech', text: '下一位', modelId: 'm' } as const
  const group = { ...table, guests: ['guard', 'porter'], turns: [
    { ...turn, responder: 'guard' },
    { ...turn, responder: 'captain', privateTo: 'captain' },
    { ...turn, departing: 'guard', reply: null },
  ] }
  expect(nextSeat(group, send)).toBe('porter')
  expect(nextSeat({ ...group, turns: [...group.turns, { ...turn, responder: 'porter' }] }, send)).toBe('captain')
})

it('只发送场景、许可证据和当前桌公开对白，不带导演计划、任务标识、会话和工具', () => {
  const request = tavernRequest(table, context, model)
  const payload = JSON.stringify(request)
  for (const value of ['船主', '桥已断', '冷静', '信使', '还没到。', '开船吗？']) expect(payload).toContain(value)
  expect(payload).not.toMatch(/导演秘密|local-only|history-only|task|captain/)
  expect(request.tools).toBeUndefined()
  expect(() => tavernRequest(table, { ...context, sourceHash: 'changed' }, model)).toThrow()
})

it('换小窗口时按整轮裁剪，当前动作无法装入则拒绝发送且保留原文', () => {
  const long = { ...table, turns: [{ ...turn, reply: '渡'.repeat(5000) }, table.turns[1]] }
  expect(JSON.stringify(tavernRequest(long, context, { ...model, contextWindow: 64000 }))).toContain('前一轮')
  const small = JSON.stringify(tavernRequest(long, context, model))
  expect(small).not.toContain('前一轮')
  expect(small).toContain('开船吗？')
  expect(() => tavernRequest(long, context, { ...model, maxInputTokens: 20 })).toThrow()
  expect(long.turns[0].reply).toHaveLength(5000)
})

it('渡口私语先按席位隔离再压缩，换窗和分支恢复都不会把船主的私语或回复发给护卫', () => {
  const secret = { ...turn, text: '密信藏在舵下', reply: '暗号是月光', privateTo: 'captain', responder: 'captain' }
  const branch = { ...table, parentBranchId: 'original', guests: ['guard'], turns: [
    { ...turn, text: '远处', reply: '水'.repeat(5000) }, secret, turn, { ...table.turns[1], responder: 'guard' },
  ] }
  for (const window of [64000, 8192, 64000]) {
    const request = tavernRequest(branch, { ...context, name: '护卫', uid: 'guard' }, { ...model, contextWindow: window })
    expect(JSON.stringify(request)).not.toMatch(/密信|月光|captain|original/)
    expect(JSON.stringify(request)).toContain('开船吗？')
  }
  expect(() => tavernRequest(branch, context, model)).toThrow()
  const own = tavernRequest({ ...branch, turns: [secret, table.turns[1]] }, context, model)
  expect(JSON.stringify(own)).toContain('密信藏在舵下')
  expect(JSON.stringify(own)).toContain('暗号是月光')
})
