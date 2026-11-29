import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { HIERARCHY_SCHEMA_V1, MemoryHierarchy } from '../../electron/story-memory/hierarchy'
import { StoryMemoryRepository } from '../../electron/story-memory/repository'
import { migrateStoryMemory } from '../../electron/story-memory/schema'
import type { StoryMemoryFact, StoryMemorySourceChange } from '../core/domain/story-memory'

const projectId = 'novel'
const openConnections: DatabaseSync[] = []

function fixture() {
  const db = new DatabaseSync(':memory:')
  openConnections.push(db)
  migrateStoryMemory(db, projectId)
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_hierarchy_projections'").get()) db.exec(HIERARCHY_SCHEMA_V1)
  return { db, repo: new StoryMemoryRepository(db, projectId), hierarchy: new MemoryHierarchy(db, projectId) }
}

function accepted(storySeq: number, sourceEventSeq = storySeq, storyBranchId = 'main') {
  const text = `第 ${storySeq} 章正式正文 ${sourceEventSeq}`
  const change: StoryMemorySourceChange = {
    projectId, storyBranchId, sourceId: `chapter-${storySeq}`, revisionId: `rev-${sourceEventSeq}`,
    contentHash: createHash('sha256').update(text).digest('hex'),
    sourceEventSeq, eventId: `event-${sourceEventSeq}`, kind: 'accepted', storySeq, committedAtMs: sourceEventSeq,
  }
  return { text, change }
}

function publish(repo: StoryMemoryRepository, record: ReturnType<typeof accepted>, values: Partial<StoryMemoryFact>[] = []) {
  const { text, change } = record
  expect(repo.recordSource(change).status).toBe('queued')
  const claim = repo.claim(change.storyBranchId, change.committedAtMs)!
  expect(repo.publish(claim, text, values.map((value, index) => ({
    kind: 'event', key: `${change.sourceId}-${index}`, value: `章节事件 ${change.storySeq}`,
    evidence: { quote: text, startOffset: 0, endOffset: text.length }, storyFromSeq: change.storySeq, ...value,
  })), change.committedAtMs + 1)).toBe('committed')
}

afterEach(() => {
  for (const db of openConnections.splice(0)) db.close()
})

describe('小说记忆层级 SQLite 投影', () => {
  it('持久化章弧、结束卷和有界全书状态，按关闭时点排除私有和未揭露证据', () => {
    const { hierarchy, repo } = fixture()
    for (let i = 1; i <= 12; i++) {
      const values: Partial<StoryMemoryFact>[] = i === 1
        ? [{ value: '迟揭露', revealedAtSeq: 11 }, { value: '私有', povEntityId: 'someone' }, { value: '未揭露', revealedAtSeq: 50 }]
        : [{ value: `公开 ${i}` }]
      publish(repo, accepted(i), values)
    }
    publish(repo, accepted(1, 1, 'alternate'), [{ value: '另一剧情分支' }])

    expect(hierarchy.refresh('main', 12, [{ id: 'first', completed: true, chapterIds: ['chapter-1', 'chapter-2'] }]))
      .toBe('saved')
    const arc = hierarchy.read('main', 'arc:1')!
    expect(arc.sources).toHaveLength(10)
    expect(arc.entries.map(item => item.text)).not.toContain('迟揭露')
    expect(hierarchy.read('main', 'volume:first')?.entries.map(item => item.text)).toEqual(['公开 2'])
    expect(hierarchy.read('main', 'book')?.entries.map(item => item.text)).toContain('迟揭露')
    expect(JSON.stringify(hierarchy.read('main', 'book'))).not.toMatch(/私有|未揭露|另一剧情分支/u)
    expect(hierarchy.read('alternate', 'book')).toBeNull()
    expect(hierarchy.list('main', 'arc:1', 1)).toEqual([{ key: 'book', kind: 'book', sourceWatermark: 12 }])
    expect(hierarchy.recent('main', 1)).toMatchObject([
      { kind: 'arc', key: 'arc:1' }, { kind: 'book', entries: expect.arrayContaining([expect.objectContaining({ text: '迟揭露' })]) },
      { kind: 'volume', entries: [expect.objectContaining({ text: '公开 2' })] },
    ])
  })

  it('源修订后旧投影立即失效，过期刷新不能覆盖新水位', () => {
    const { repo, hierarchy } = fixture()
    publish(repo, accepted(1), [{ value: '旧事实' }])
    expect(hierarchy.refresh('main', 1, [])).toBe('saved')
    expect(hierarchy.read('main', 'book')?.entries.map(item => item.text)).toEqual(['旧事实'])

    publish(repo, accepted(1, 2), [{ value: '新事实' }])
    expect(hierarchy.read('main', 'book')).toBeNull()
    expect(hierarchy.list('main')).toEqual([])
    expect(hierarchy.refresh('main', 1, [])).toBe('stale')
    expect(hierarchy.refresh('main', 2, [])).toBe('saved')
    expect(hierarchy.refresh('main', 1, [])).toBe('stale')
    expect(hierarchy.read('main', 'book')?.entries.map(item => item.text)).toEqual(['新事实'])
    hierarchy.invalidate('main')
    expect(hierarchy.read('main', 'book')).toBeNull()
  })

  it('同水位事实撤销使旧投影不可用，刷新失败回滚全部投影', () => {
    const { db, repo, hierarchy } = fixture()
    publish(repo, accepted(1), [{ value: '已撤销的事实' }])
    expect(hierarchy.refresh('main', 1, [{ id: 'volume', completed: true, chapterIds: ['chapter-1'] }])).toBe('saved')
    db.prepare(`UPDATE memory_versions SET status='rejected'`).run()
    expect(hierarchy.read('main', 'book')).toBeNull()
    db.exec(`CREATE TRIGGER fail_book BEFORE UPDATE ON memory_hierarchy_projections
      WHEN NEW.summary_key='book' BEGIN SELECT RAISE(ABORT, 'test rollback'); END`)

    expect(() => hierarchy.refresh('main', 1, [])).toThrow('test rollback')
    expect(db.prepare('SELECT summary_key FROM memory_hierarchy_projections ORDER BY summary_key').all())
      .toEqual([{ summary_key: 'book' }, { summary_key: 'volume:volume' }])
    db.exec('DROP TRIGGER fail_book')
    expect(hierarchy.refresh('main', 1, [])).toBe('saved')
    expect(hierarchy.read('main', 'book')?.entries).toEqual([])
    expect(hierarchy.read('main', 'volume:volume')).toBeNull()
  })

  it('晚到的正式证据使同水位投影失效，仅重算当前分支', () => {
    const { repo, hierarchy } = fixture()
    const main = accepted(1)
    publish(repo, accepted(1, 1, 'alternate'), [{ value: '其他分支的事实' }])
    expect(repo.recordSource(main.change).status).toBe('queued')
    expect(hierarchy.refresh('main', 1, [])).toBe('saved')
    expect(hierarchy.refresh('alternate', 1, [])).toBe('saved')
    expect(hierarchy.read('main', 'book')?.entries).toEqual([])

    const claim = repo.claim('main', 1)!
    expect(repo.publish(claim, main.text, [{ kind: 'event', key: 'late', value: '晚到的正式证据', storyFromSeq: 1,
      evidence: { quote: main.text, startOffset: 0, endOffset: main.text.length } }], 2)).toBe('committed')

    expect(hierarchy.read('main', 'book')).toBeNull()
    expect(hierarchy.list('main')).toEqual([])
    expect(hierarchy.read('alternate', 'book')?.entries.map(item => item.text)).toEqual(['其他分支的事实'])
    expect(hierarchy.refresh('main', 1, [])).toBe('saved')
    expect(hierarchy.read('main', 'book')?.entries.map(item => item.text)).toEqual(['晚到的正式证据'])
  })
})
