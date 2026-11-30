import { describe, expect, it, vi } from 'vitest'
import type { EmbeddingSpaceDescriptor } from '../embedding-space'
import { createRetrievalEmbedding } from './vector-embedding'

const space: EmbeddingSpaceDescriptor = {
  providerAdapter: 'test',
  endpointFingerprint: 'local',
  modelId: 'embedding-a',
  modelRevisionOrUnknown: null,
  dimensions: 2,
  distanceMetric: 'l2',
  normalizeVersion: 'unit-l2-v1',
  documentPrefix: 'passage: ',
  queryPrefix: 'query: ',
  preprocessingVersion: 'prefix-v1',
}

describe('检索嵌入', () => {
  it('保留无效行的位置，并为角色不同的同一输入使用各自的缓存', async () => {
    const provider = vi.fn(async (inputs: string[]) =>
      inputs.map(input => input === 'passage: broken' ? [0, 0] : input.startsWith('query:') ? [0, 3] : [4, 0]))
    const embedding = createRetrievalEmbedding(space, provider)
    expect(await embedding.embedDocuments(['same', 'broken', 'last'])).toEqual([
      { vector: [1, 0] }, { reason: 'invalid-vector' }, { vector: [1, 0] },
    ])
    expect(await embedding.embedQuery('same')).toEqual({ vector: [0, 1] })
    expect(await embedding.embedQuery('same')).toEqual({ vector: [0, 1] })
    expect(await embedding.embedDocuments(['same'])).toEqual([{ vector: [1, 0] }])
    expect(provider.mock.calls.map(([inputs]) => inputs)).toEqual([
      ['passage: same', 'passage: broken', 'passage: last'], ['query: same'],
    ])
  })

  it('在响应行数变化时拒绝整个批次，防止缺失行后面的向量错位', async () => {
    const embedding = createRetrievalEmbedding(space, async () => [[1, 0], [0, 1]])
    expect(await embedding.embedDocuments(['a', 'b', 'c'])).toEqual([
      { reason: 'embedding-batch-mismatch' }, { reason: 'embedding-batch-mismatch' },
      { reason: 'embedding-batch-mismatch' },
    ])
  })

  it('只接受维度正确、每项有限且范数非零的向量', async () => {
    const embedding = createRetrievalEmbedding(space, async () =>
      [[1], [Number.NaN, 1], [1, Number.POSITIVE_INFINITY], [Number.MAX_VALUE, Number.MAX_VALUE]])
    const results = await embedding.embedDocuments(['a', 'b', 'c', 'd'])
    expect(results.slice(0, 3)).toEqual(Array.from({ length: 3 }, () => ({ reason: 'invalid-vector' })))
    expect(results[3]).toEqual({ vector: [expect.closeTo(Math.SQRT1_2, 12), expect.closeTo(Math.SQRT1_2, 12)] })
  })

  it('同维异模型、查询前缀和预处理版本各自改变空间身份', () => {
    const provider = async () => [[1, 0]]
    const spaces = [
      space, { ...space, modelId: 'embedding-b' }, { ...space, queryPrefix: 'find:' },
      { ...space, preprocessingVersion: 'prefix-v2' },
    ]
    expect(new Set(spaces.map(descriptor => createRetrievalEmbedding(descriptor, provider).spaceId)).size).toBe(4)
  })

  it('合并同一空间同时进行的同文本查询', async () => {
    let calls = 0
    const embedding = createRetrievalEmbedding(space, async () => {
      calls++
      return [[1, 0]]
    })
    expect(await Promise.all([embedding.embedQuery('same'), embedding.embedQuery('same')])).toEqual([
      { vector: [1, 0] }, { vector: [1, 0] },
    ])
    expect(calls).toBe(1)
  })
})
