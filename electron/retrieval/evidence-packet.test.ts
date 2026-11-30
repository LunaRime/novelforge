import { expect, it } from 'vitest'
import type { LocatedRetrievalCandidate, RetrievalScope } from '../../src/core'
import { estimateTokensHeuristic } from '../../src/services/agent/token-budget'
import { retrievalContentHash, type IndexedRetrievalChunk } from './chunks'
import { assembleRetrievalEvidence, rankRetrievalEvidence } from './evidence-packet'

const scope: RetrievalScope = { projectId: 'p', storyBranchId: 'main', sourceWatermark: 40, acceptedThroughSeq: 40, querySpaceId: null }
const text = '门锁有三道红纹。河滩上有一串空响的铃。'

function chunk(id: string, start = 0, end = text.length): IndexedRetrievalChunk {
  return { chunkId: id, projectId: 'p', storyBranchId: 'main', sourceId: id, revisionId: 'rev1', sourceEventSeq: 16,
    contentHash: retrievalContentHash(text), locator: 'chapter:12', title: '旧渡', kind: 'chapter', authority: 'accepted',
    text: text.slice(start, end), offsetStart: start, offsetEnd: end, ordinal: 0, storyFromSeq: 12, storySeq: 12 }
}

const hit = (source: IndexedRetrievalChunk): LocatedRetrievalCandidate => ({ ...source, generationId: 'g', channel: 'lexical' })

it('融合前排除超前、异分支、隐藏视角、草稿与未知空间，保留远期正例', () => {
  const near = hit(chunk('near'))
  const far = hit(chunk('far'))
  const forbidden = [
    { ...hit(chunk('future')), storyFromSeq: 41 },
    { ...hit(chunk('alternate')), storyBranchId: 'another' },
    { ...hit(chunk('pov')), povId: 'unknown-to-reader' },
    { ...hit(chunk('planned')), planned: true },
    { ...hit(chunk('late-receipt')), sourceEventSeq: 41 },
    { ...hit(chunk('unknown-vector')), channel: 'vector' as const, spaceId: null },
  ]
  const result = rankRetrievalEvidence(scope, 'g', 'both', 2, [[...forbidden, near], [{ ...near, channel: 'entity' }]], [[far, near]])
  expect(result.map(row => row.chunkId)).toEqual(['near', 'far'])
  expect(result[0].channels).toEqual(['lexical', 'entity'])
})

it('邻段跨版本或原文改变时不组装，预算包含引用位置、标签与完整 JSON 文本', async () => {
  const outdated = chunk('outdated')
  const seed = chunk('split-source', 0, 10)
  const adjacent = { ...seed, chunkId: 'adjacent', ordinal: 1, offsetStart: 8, offsetEnd: text.length, text: text.slice(8) }
  const ranked = rankRetrievalEvidence(scope, 'g', 'global', 2, [], [[hit(outdated), hit(seed)]])
  const assemble = (max: number) => assembleRetrievalEvidence(ranked, {
    locate: row => row.chunkId === 'outdated' ? outdated : seed,
    load: async row => row.chunkId === 'outdated' ? `${text}原稿已改。` : text,
    neighbors: () => [{ ...adjacent, revisionId: 'other-revision', text: '别的版本' }, adjacent],
  }, 2, max)
  const withNeighbor = await assemble(400)
  expect(withNeighbor.hits).toMatchObject([{ chunkId: 'split-source', offsetStart: 0, offsetEnd: text.length, text }])
  expect(withNeighbor.tokenCount).toBe(estimateTokensHeuristic(withNeighbor.context))
  const noRoomForCitation = await assemble(estimateTokensHeuristic(text))
  expect(noRoomForCitation).toEqual({ hits: [], tokenCount: 0, context: '' })
})
