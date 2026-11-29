import { describe, expect, it } from 'vitest'
import { admitsRetrievalCandidate, type RetrievalCandidate, type RetrievalScope } from './evidence-scope'

const scope: RetrievalScope = {
  projectId: 'project-a',
  storyBranchId: 'story-main',
  sourceWatermark: 17,
  acceptedThroughSeq: 50,
  povId: 'character-a',
  querySpaceId: 'embedding-v1:model-a',
}

const candidate: RetrievalCandidate = {
  projectId: scope.projectId,
  storyBranchId: scope.storyBranchId,
  sourceEventSeq: 17,
  storyFromSeq: 10,
  channel: 'lexical',
}

describe('检索证据准入', () => {
  it('允许同一分支的已提交事实，生效和揭晓时点的上界包含当前截止章', () => {
    expect(admitsRetrievalCandidate(scope, {
      ...candidate, storyFromSeq: 50, revealedAtSeq: 50, povId: 'character-a',
    })).toBe(true)
  })

  it.each([
    ['其他项目', { projectId: 'project-b' }],
    ['其他分支', { storyBranchId: 'story-alternate' }],
    ['尚未到达的来源版本', { sourceEventSeq: 18 }],
    ['未来场景', { storyFromSeq: 51 }],
    ['当前章尚未揭晓的信息', { revealedAtSeq: 51 }],
    ['到当前章已过期的事实', { storyToSeq: 50 }],
    ['其他视角独有的信息', { povId: 'character-b' }],
    ['未获准的剧情计划', { planned: true }],
    ['缺失有效来源水位', { sourceEventSeq: Number.NaN }],
    ['无效的揭晓时点', { revealedAtSeq: -1 }],
  ] as const)('拒绝%s，哪怕同时命中多种检索通道', (_name, changes) => {
    for (const channel of ['lexical', 'entity'] as const) {
      expect(admitsRetrievalCandidate(scope, { ...candidate, ...changes, channel })).toBe(false)
    }
    expect(admitsRetrievalCandidate(scope, {
      ...candidate, ...changes, channel: 'vector', spaceId: scope.querySpaceId,
    })).toBe(false)
  })

  it('未指定视角时仅采用公开事实，显式采用计划也受剧情时点限制', () => {
    expect(admitsRetrievalCandidate({ ...scope, povId: undefined }, { ...candidate, povId: 'character-a' })).toBe(false)
    expect(admitsRetrievalCandidate({ ...scope, includePlanned: true }, { ...candidate, planned: true })).toBe(true)
    expect(admitsRetrievalCandidate({ ...scope, includePlanned: true }, {
      ...candidate, planned: true, storyFromSeq: 51,
    })).toBe(false)
  })

  it('语义通道只采用同空间向量，空间未知时保留词法通道', () => {
    const vector = { ...candidate, channel: 'vector' } as const
    expect(admitsRetrievalCandidate(scope, { ...vector, spaceId: scope.querySpaceId })).toBe(true)
    expect(admitsRetrievalCandidate(scope, { ...vector, spaceId: 'embedding-v1:model-b' })).toBe(false)
    expect(admitsRetrievalCandidate(scope, { ...vector, spaceId: null })).toBe(false)
    expect(admitsRetrievalCandidate({ ...scope, querySpaceId: null }, { ...vector, spaceId: null })).toBe(false)
    expect(admitsRetrievalCandidate({ ...scope, querySpaceId: null }, candidate)).toBe(true)
  })

  it('拒绝缺少已采纳时点的请求，允许首次提交前读取已核对的全局设定', () => {
    expect(admitsRetrievalCandidate({ ...scope, acceptedThroughSeq: Infinity }, candidate)).toBe(false)
    expect(admitsRetrievalCandidate({ ...scope, sourceWatermark: 0, acceptedThroughSeq: 0 }, {
      ...candidate, sourceEventSeq: 0, storyFromSeq: 0,
    })).toBe(true)
  })
})
