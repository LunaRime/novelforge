import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  collectPilotLegacyToolReferences, collectPilotToolReferences, rewritePilotToolReferences,
} from './pilot-tool-references'

const ref = (digit: string, conversationId = 'owner') => ({ uri: `agent-result://${digit.repeat(64)}`, conversationId })
const call = (resultReference: unknown, status = 'completed') => ({ id: 'call-1', status, resultReference })
const message = (toolCalls: unknown[]) => ({ role: 'assistant', content: '答复', toolCalls })

describe('会话账本工具引用投影', () => {
  it('只收集归档、内联分卷、回退和子会话的已完成结构化回执', () => {
    const raw = JSON.stringify({
      id: 'owner',
      messages: [message([call(ref('a')), call(ref('b'), 'running')]), { role: 'user', toolCalls: [call(ref('f'))] }],
      compressed: [{ batch: 1, original: [message([call(ref('c')), call(ref('a'))])] }],
      rewound: [{ messageId: 'm-1', messages: [message([call(ref('d'))])] }],
      subSessions: [{ id: 's-1', messages: [message([call(ref('d'))])], toolCalls: [call(ref('e'))] }],
      metadata: { toolCalls: [call(ref('f'))] },
      rollingSummary: JSON.stringify(call(ref('f'))),
    })
    expect(collectPilotToolReferences(raw)).toEqual([ref('a'), ref('c'), ref('d'), ref('e')])
  })

  it('读取分卷文件和分卷消息快照，忽略非法批次和残缺回执', () => {
    const batch = [message([call(ref('a')), { status: 'completed', resultReference: ref('f') }])]
    const raw = JSON.stringify({ version: 1, batches: { '1': batch, invalid: [message([call(ref('f'))])] } })
    expect(collectPilotToolReferences(raw)).toEqual([ref('a')])
    expect(collectPilotToolReferences(JSON.stringify(batch))).toEqual([ref('a')])
    expect(collectPilotToolReferences(JSON.stringify({ version: 2, batches: { '1': batch } }))).toEqual([])
    expect(collectPilotToolReferences('{')).toEqual([])
  })

  it('旧路径只来自有来源和完整摘要的结构化回执字段', () => {
    const legacy = { path: join(tmpdir(), 'agent-results', `${'a'.repeat(64)}.txt`), sourceHash: 'a'.repeat(64), conversationId: 'owner' }
    const raw = JSON.stringify({ messages: [message([
      call(legacy), call(legacy), call({ ...legacy, sourceHash: 'a'.repeat(12) }),
      { id: 'path-text', status: 'completed', result: legacy.path },
      call({ ...legacy, path: 'relative.txt' }),
      call({ ...legacy, conversationId: '' }),
    ])] })
    expect(collectPilotLegacyToolReferences(raw)).toEqual([legacy])
    expect(collectPilotToolReferences(raw)).toEqual([])
  })

  it('分叉只把已核验的来源引用改写为子会话 URI', () => {
    const legacy = { path: join(tmpdir(), 'agent-results', `${'c'.repeat(64)}.txt`), sourceHash: 'c'.repeat(64), conversationId: 'owner' }
    const unverifiedPath = { ...legacy, path: join(tmpdir(), 'unverified', `${'c'.repeat(64)}.txt`) }
    const raw = JSON.stringify({
      messages: [message([call(ref('a')), call(ref('b')), call(ref('a', 'unrelated')), call(legacy), call(unverifiedPath), call(ref('a'), 'failed')])],
      notes: JSON.stringify(ref('a')),
    })
    const verified = new Set(['a'.repeat(64), 'c'.repeat(64)])
    const rewritten = JSON.parse(rewritePilotToolReferences(raw, 'owner', 'child', verified, new Set([legacy.path])))
    expect(rewritten).toEqual({
      messages: [message([call(ref('a', 'child')), call(ref('b')), call(ref('a', 'unrelated')), call(ref('c', 'child')), call(unverifiedPath), call(ref('a'), 'failed')])],
      notes: JSON.stringify(ref('a')),
    })
    expect(rewritePilotToolReferences(`  ${raw}\n`, 'owner', 'child', new Set())).toBe(`  ${raw}\n`)
    expect(rewritePilotToolReferences(raw, 'owner', 'invalid/child', new Set(['a'.repeat(64)]))).toBe(raw)
  })
})
