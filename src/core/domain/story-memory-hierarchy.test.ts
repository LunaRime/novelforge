import { describe, expect, it } from 'vitest'
import type { StorySourceSnapshot } from './source-identity'
import { planStoryMemoryHierarchy, type StoryMemoryChapter, type StoryMemoryFact } from './story-memory-hierarchy'

const scope: StorySourceSnapshot = { projectId: 'novel', storyBranchId: 'main', sourceWatermark: 25 }

function chapter(seq: number, override: Partial<StoryMemoryChapter> = {}): StoryMemoryChapter {
  return {
    projectId: scope.projectId, storyBranchId: scope.storyBranchId, sourceId: `chapter-${seq}`,
    revisionId: `revision-${seq}`, contentHash: `hash-${seq}`, sourceEventSeq: seq,
    storySeq: seq, status: 'accepted', ...override,
  }
}

function fact(source: StoryMemoryChapter, text: string, override: Partial<StoryMemoryFact> = {}): StoryMemoryFact {
  return { memoryId: `memory-${source.sourceId}`, versionId: `version-${source.sourceId}`,
    source, text, status: 'active', ...override }
}

describe('小说记忆层级', () => {
  it('每十个不同的已采纳章节按剧情顺序留弧检查点', () => {
    const chapters = Array.from({ length: 23 }, (_, i) => chapter(i + 1))
    const revision = chapter(8, { revisionId: 'revision-8-new', contentHash: 'hash-8-new', sourceEventSeq: 24 })
    const withdrawn = chapter(13, { status: 'withdrawn', sourceEventSeq: 25 })
    const future = chapter(1, { status: 'withdrawn', sourceEventSeq: 26 })
    const foreign = chapter(2, { storyBranchId: 'other', status: 'withdrawn', sourceEventSeq: 24 })
    const { arcs } = planStoryMemoryHierarchy(scope, [revision, withdrawn, future, foreign, ...chapters.reverse()], [], [])

    expect(arcs.map(arc => [arc.key, arc.sources.length])).toEqual([['arc:1', 10], ['arc:2', 10]])
    expect(arcs[0].sources[0].sourceId).toBe('chapter-1')
    expect(arcs[0].sources[7]).toMatchObject({ revisionId: 'revision-8-new', contentHash: 'hash-8-new' })
    expect(arcs[1].sources.some(source => source.sourceId === 'chapter-13')).toBe(false)
    expect(arcs[1].sources.at(-1)?.sourceId).toBe('chapter-21')
    expect(arcs.every(arc => arc.sourceWatermark === scope.sourceWatermark)).toBe(true)
  })

  it('只合并结束且成员都有有效正文的卷，并按重要性压缩重复事实', () => {
    const first = chapter(1)
    const second = chapter(2)
    const volumes = [
      { id: 'finished', chapterIds: [second.sourceId, first.sourceId], completed: true },
      { id: 'working', chapterIds: [second.sourceId], completed: false },
      { id: 'missing', chapterIds: [first.sourceId, 'not-accepted'], completed: true },
    ]
    const facts = [
      fact(first, '重复的设定', { priority: 'detail' }),
      fact(second, '重复的设定', { priority: 'constraint' }),
      fact(first, '来源过时', { source: { ...first, contentHash: 'different' } }),
    ]
    const plan = planStoryMemoryHierarchy(scope, [first, second], volumes, facts)

    expect(plan.volumes).toHaveLength(1)
    expect(plan.volumes[0]).toMatchObject({ key: 'volume:finished', sourceWatermark: 25, entries: [{ text: '重复的设定', versionId: 'version-chapter-2' }] })
    expect(plan.volumes[0].sources.map(source => source.sourceId)).toEqual([first.sourceId, second.sourceId])
    expect(plan.volumes[0].entries).toHaveLength(1)
  })

  it('全书状态按同一预算排序有效事实和里程碑，不会截断证据正文或引入其他分支', () => {
    const first = chapter(1, { milestone: { text: '旧城失守' } })
    const second = chapter(2, { milestone: { text: '反攻开始' } })
    const facts = [
      fact(first, '背景背景背景背景背景背景', { priority: 'detail' }),
      fact(second, '必须保留约束', { priority: 'constraint' }),
      fact(second, '不再有效', { status: 'stale' }),
      fact(first, '另一个分支', { source: { ...first, storyBranchId: 'other' } }),
    ]
    const expected = planStoryMemoryHierarchy(scope, [first, second], [], facts, 12)
    const reordered = planStoryMemoryHierarchy(scope, [second, first], [], [...facts].reverse(), 12)

    expect(expected).toEqual(reordered)
    expect(expected.book.entries.map(entry => entry.text)).toEqual(['必须保留约束', '反攻开始'])
    expect(expected.book.sources.map(source => source.sourceId)).toEqual([second.sourceId])
    expect(expected.book.omitted).toBe(2)
    expect(expected.book.entries.map(entry => entry.text).join('\n').length).toBeLessThanOrEqual(12)
  })

  it('全书证据规模有界，摘要投影只公开来源作用域字段', () => {
    const connection = { ...scope, sourceWatermark: 4_000, connectionToken: 'private-connection-token' }
    const chapters = Array.from({ length: 4_000 }, (_, i) => chapter(i + 1, { milestone: { text: `重大事件 ${i}` } }))
    const plan = planStoryMemoryHierarchy(connection, chapters, [], [])

    expect(plan.arcs).toHaveLength(400)
    expect(plan.book.entries).toHaveLength(32)
    expect(plan.book.sources).toHaveLength(32)
    expect(plan.book.omitted).toBe(3_968)
    expect(JSON.stringify(plan)).not.toContain(connection.connectionToken)
  })

  it('同一事件出现不同版本时不确认旧来源，直到后续明确版本覆盖冲突', () => {
    const before = chapter(1)
    const conflicting = chapter(1, { revisionId: 'other-revision', contentHash: 'other-hash' })
    const after = chapter(1, { revisionId: 'new-revision', contentHash: 'new-hash', sourceEventSeq: 3 })
    const originalFact = fact(before, '剧情事实旧版')
    const newFact = fact(after, '剧情事实新版')
    expect(planStoryMemoryHierarchy(scope, [before, conflicting], [], [originalFact]).book.entries).toEqual([])
    expect(planStoryMemoryHierarchy(scope, [before, conflicting, after], [], [originalFact, newFact]).book.entries)
      .toMatchObject([{ text: '剧情事实新版', source: { revisionId: 'new-revision' } }])
  })
})
