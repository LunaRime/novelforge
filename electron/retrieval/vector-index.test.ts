// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RetrievalScope } from '../../src/core/retrieval/evidence-scope'
import { createRetrievalEmbedding } from './vector-embedding'
import { openVectorIndex, unitVectorCosine, type VectorIndex, type VectorIndexChunk } from './vector-index'

const vectors: Record<string, number[]> = {
  same: [1, 0], oblique: [0.6, 0.8], orthogonal: [0, 1], opposite: [-1, 0], broken: [0, 0],
}

function makeEmbedding(metric: 'l2' | 'cosine' | 'dot' = 'l2', modelId = 'native-fixture') {
  return createRetrievalEmbedding({
    providerAdapter: 'fixture', endpointFingerprint: 'native-test', modelId, modelRevisionOrUnknown: null,
    dimensions: 2, distanceMetric: metric, normalizeVersion: 'unit-l2-v1',
    documentPrefix: '', queryPrefix: '', preprocessingVersion: 'prefix-v1',
  }, async inputs => inputs.map(input => vectors[input]))
}

function chunk(chunkId: string, text: string, metadata: Partial<VectorIndexChunk> = {}): VectorIndexChunk {
  return {
    projectId: 'project', storyBranchId: 'main', sourceId: 'source', revisionId: 'revision',
    chunkId, text, sourceEventSeq: 5, storySeq: 3, storyFromSeq: 3, ...metadata,
  }
}

describe('原生 LanceDB 向量索引', () => {
  let directory: string
  let index: VectorIndex | null
  const embedding = makeEmbedding()
  const scope: RetrievalScope = {
    projectId: 'project', storyBranchId: 'main', sourceWatermark: 5, acceptedThroughSeq: 5,
    querySpaceId: embedding.spaceId,
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'novelforge-p3-vector-'))
    index = null
  })

  afterEach(async () => {
    index?.close()
    await rm(directory, { recursive: true, force: true })
  })

  it.each([
    ['l2', [0, 0.8, 2, 4]], ['cosine', [0, 0.4, 1, 2]], ['dot', [0, 0.4, 1, 2]],
  ] as const)('用锁定 SDK 测量 %s 真实单位并转为余弦', async (metric, expectedDistances) => {
    const adapter = makeEmbedding(metric)
    index = await openVectorIndex(directory, adapter)
    const names = ['same', 'oblique', 'orthogonal', 'opposite']
    await index.add(names.map(name => chunk(name, name)))
    const result = await index.search('same', { ...scope, querySpaceId: adapter.spaceId }, { limit: 4 })
    expect(result.hits.map(row => row.chunkId)).toEqual(names)
    expect(result.hits.map(row => row.vectorDistance)).toEqual(expectedDistances.map(value => expect.closeTo(value, 6)))
    expect(result.hits.map(row => row.cosineSimilarity)).toEqual([1, 0.6, 0, -1].map(value => expect.closeTo(value, 6)))
  })

  it('使用不同公式处理欧氏距离与平方距离', () => {
    expect(unitVectorCosine({ unit: 'euclidean', value: Math.sqrt(2) })).toBeCloseTo(0)
    expect(unitVectorCosine({ unit: 'squared-l2', value: 2 })).toBe(0)
  })

  it('在 Top K 前执行范围、时点、计划、知情和精确来源过滤', async () => {
    index = await openVectorIndex(directory, embedding)
    const allowed = chunk("allowed'\\id", 'oblique', { sourceId: 'retained', storySeq: 4, storyFromSeq: 4, revealedAtSeq: 5 })
    await index.add([
      chunk('wrong-project', 'same', { projectId: 'other' }),
      chunk('wrong-branch', 'same', { storyBranchId: 'side' }),
      chunk('future-event', 'same', { sourceEventSeq: 6 }),
      chunk('future-content', 'same', { storyFromSeq: 6 }),
      chunk('future-reveal', 'same', { revealedAtSeq: 6 }),
      chunk('expired', 'same', { storyToSeq: 5 }),
      chunk('secret', 'same', { povId: "seer'\\id" }),
      chunk('planned', 'same', { planned: true }),
      chunk('old', 'same', { storySeq: 2, storyFromSeq: 2 }),
      allowed,
    ])
    expect((await index.search('same', scope, { limit: 1, minimumStorySeq: 3 })).hits.map(row => row.chunkId))
      .toEqual([allowed.chunkId])
    expect((await index.search('same', { ...scope, povId: "seer'\\id" }, { limit: 1 })).hits).toHaveLength(1)
    expect((await index.search('same', scope, { limit: 1, eligible: [{ ...allowed, revisionId: 'wrong' }] })).hits).toEqual([])
    expect((await index.search('same', scope, { limit: 1, eligible: [allowed] })).hits.map(row => row.chunkId))
      .toEqual([allowed.chunkId])
  })

  it('局部范围依章号过滤，并纳入没有章号的有效设定', async () => {
    index = await openVectorIndex(directory, embedding)
    await index.add([
      chunk('earlier', 'same', { storySeq: 1, storyFromSeq: 3 }),
      chunk('future-location', 'same', { storySeq: 6, storyFromSeq: 3 }),
      chunk('setting', 'oblique', { storySeq: undefined, storyFromSeq: 0 }),
    ])
    expect((await index.search('same', scope, { limit: 1, minimumStorySeq: 3 })).hits.map(row => row.chunkId))
      .toEqual(['setting'])
  })

  it('空间不同或未知时不给出语义匹配，也不改变已有代际', async () => {
    index = await openVectorIndex(directory, embedding)
    await index.add([chunk('saved', 'same')])
    expect(await index.search('same', { ...scope, querySpaceId: null }, { limit: 1 })).toEqual({
      hits: [], degradedReason: 'embedding-space-unavailable',
    })
    const another = makeEmbedding('l2', 'same-dimension-different-model')
    expect(await index.search('same', { ...scope, querySpaceId: another.spaceId }, { limit: 1 })).toEqual({
      hits: [], degradedReason: 'embedding-space-unavailable',
    })
    const independentIndex = await openVectorIndex(directory, another)
    try {
      expect((await independentIndex.search('same', { ...scope, querySpaceId: another.spaceId }, { limit: 1 })).hits).toEqual([])
      expect((await index.search('same', scope, { limit: 1 })).hits.map(row => row.chunkId)).toEqual(['saved'])
    } finally {
      independentIndex.close()
    }
  })

  it('单行坏向量不会错配后续块，重复批次可以重放且替换只删指定来源', async () => {
    index = await openVectorIndex(directory, embedding)
    const original = [chunk('old-a', 'same'), chunk('broken', 'broken'), chunk('old-b', 'opposite')]
    expect(await index.add(original)).toEqual({ indexed: 2, failed: [{ chunkId: 'broken', reason: 'invalid-vector' }] })
    await index.add(original)
    await index.add([chunk('side', 'same', { storyBranchId: 'side' }), chunk('new', 'oblique', { revisionId: 'next' })])
    const search = () => index!.search('same', scope, { limit: 8 })
    expect((await search()).hits.map(row => [row.chunkId, row.vectorDistance])).toEqual([
      ['old-a', 0], ['new', expect.closeTo(0.8, 6)], ['old-b', 4],
    ])
    await index.removeSource({ projectId: 'project', storyBranchId: 'main', sourceId: 'source' }, 'next')
    expect((await search()).hits.map(row => row.chunkId)).toEqual(['new'])
    expect((await index.search('same', { ...scope, storyBranchId: 'side' }, { limit: 1 })).hits.map(row => row.chunkId))
      .toEqual(['side'])
  })
})
