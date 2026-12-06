import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { openStoryMemory, StoryMemoryRepository } from '../../electron/story-memory/repository'
import { migrateStoryMemory, STORY_MEMORY_SCHEMA_VERSION } from '../../electron/story-memory/schema'
import type { StoryMemoryFact, StoryMemorySourceChange } from '../core/domain/story-memory'
import { readStoryMemoryContext } from '../../electron/story-memory/context'
import type { MemorySourceReader } from '../../electron/services/memory-source-reader'
import { encode } from 'gpt-tokenizer'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const text = '第一句。🙂林昭把旧钥匙交给了周辞。'
const quote = '林昭把旧钥匙交给了周辞'
const start = text.indexOf(quote)
const source = (seq: number, overrides: Partial<StoryMemorySourceChange> = {}): StoryMemorySourceChange => ({
  projectId: 'test-project', storyBranchId: 'main', sourceId: 'c1', revisionId: `rev-${seq}`,
  sourceEventSeq: seq, contentHash: sha(text), storySeq: 1, committedAtMs: seq * 10, eventId: `commit-${seq}`, kind: 'accepted', ...overrides,
})
const fact = (overrides: Partial<StoryMemoryFact> = {}): StoryMemoryFact => ({
  kind: 'item_ownership', key: 'old-key.owner', value: '周辞', storyFromSeq: 1,
  evidence: { quote, startOffset: start, endOffset: start + quote.length }, ...overrides,
})
const scope = (sourceWatermark: number, overrides: Partial<Parameters<StoryMemoryRepository['readFacts']>[0]> = {}) => ({
  projectId: 'test-project', storyBranchId: 'main', acceptedThroughSeq: 3, sourceWatermark, limit: 20, ...overrides,
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nf-memory-contract-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const open = () => {
    const repo = openStoryMemory(dir, 'test-project')
    cleanup.push(() => repo.close())
    return repo
  }
  return { repo: open(), open, dir }
}

it('创建隔离账本，候选导入幂等且既有工程数据库保持原样', () => {
  const { repo, open, dir } = fixture()
  expect(repo.importLegacy([{ name: 'shared.md', content: '未经证实的旧建议' }], 100)).toBe(1)
  expect(repo.importLegacy([{ name: 'shared.md', content: '未经证实的旧建议' }], 200)).toBe(0)
  const db = new DatabaseSync(join(dir, 'memory.db'))
  try { expect(db.prepare('SELECT count(*) AS count FROM memory_legacy_candidates').get()).toMatchObject({ count: 1 }) }
  finally { db.close() }
  expect(open().readFacts(scope(20))).toEqual([])
  expect(() => openStoryMemory(dir, 'wrong-project')).toThrow('Wrong story memory project')
})

it('升级二版账本保留候选和开关，重复升级安全，错误哨兵和中断无部分迁移', () => {
  const db = new DatabaseSync(':memory:')
  cleanup.push(() => db.close())
  migrateStoryMemory(db, 'test-project')
  const repo = new StoryMemoryRepository(db, 'test-project')
  repo.enable()
  repo.importLegacy([{ name: 'shared.md', content: '旧候选' }], 100)
  db.exec(`DROP TRIGGER memory_hierarchy_fact_added;
    DROP TRIGGER memory_hierarchy_fact_changed;
    DROP TRIGGER memory_hierarchy_fact_removed;
    DROP TABLE memory_hierarchy_projections;
    DROP TABLE memory_hierarchy_generations;
    PRAGMA user_version=2;
    CREATE TABLE memory_hierarchy_projections (incompatible INTEGER);`)
  expect(() => migrateStoryMemory(db, 'test-project')).toThrow()
  expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 2 })
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='memory_hierarchy_generations'").get()).toBeUndefined()
  db.exec('DROP TABLE memory_hierarchy_projections')
  migrateStoryMemory(db, 'test-project')
  migrateStoryMemory(db, 'test-project')
  expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: STORY_MEMORY_SCHEMA_VERSION })
  expect(repo.isEnabled()).toBe(true)
  expect(repo.listLegacy(1)).toMatchObject([{ content: '旧候选' }])
  db.exec('PRAGMA application_id=1')
  expect(() => migrateStoryMemory(db, 'test-project')).toThrow('Invalid story memory database')
})

it('来源重放幂等，超期任务可恢复，写入时重新核对证据和当前来源', () => {
  const { repo, open } = fixture()
  const change = source(1)
  expect(repo.recordSource(change)).toMatchObject({ status: 'queued' })
  expect(repo.recordSource(change)).toMatchObject({ status: 'already-queued' })
  expect(repo.recordSource({ ...change, revisionId: 'reused' })).toEqual({ status: 'conflict' })
  const oldWorker = repo.claim('main', 100)!
  const reopened = open()
  expect(reopened.claim('main', 101)).toBeNull()
  const restored = reopened.claim('main', 61001)!
  expect(restored.id).toBe(oldWorker.id)
  expect(restored.leaseToken).not.toBe(oldWorker.leaseToken)
  expect(reopened.publish(oldWorker, text, [fact()], 61002)).toBe('stale')
  expect(reopened.publish(restored, text, [fact({ evidence: { quote, startOffset: 0, endOffset: quote.length } })], 61002)).toBe('invalid')
  expect(reopened.readFacts(scope(1))).toEqual([])
  expect(reopened.publish(restored, text, [fact()], 61002)).toBe('committed')
  expect(reopened.readFacts(scope(1))).toMatchObject([{ value: '周辞', status: 'active', source: { revisionId: 'rev-1' } }])
  expect(reopened.readFacts(scope(0))).toEqual([])
  expect(reopened.readFacts(scope(1, { storyBranchId: 'alternate' }))).toEqual([])
})

it('来源变更立即撤回旧证据和依赖，旧模型响应无法提交', () => {
  const { repo } = fixture()
  repo.recordSource(source(1))
  expect(repo.publish(repo.claim('main', 20)!, text, [fact()], 21)).toBe('committed')
  const parent = repo.readFacts(scope(1))[0]
  repo.recordSource(source(2, { sourceId: 'c2', storySeq: 2 }))
  expect(repo.publish(repo.claim('main', 30)!, text, [fact({ key: 'clue.followup', dependencies: [parent.versionId], storyFromSeq: 2 })], 31)).toBe('committed')
  expect(repo.readFacts(scope(2))).toHaveLength(2)
  repo.recordSource(source(3))
  const late = repo.claim('main', 40)!
  repo.recordSource(source(4, { kind: 'withdrawn' }))
  expect(repo.publish(late, text, [fact()], 41)).toBe('stale')
  expect(repo.readFacts(scope(4))).toEqual([])
})

it('事实冲突保留两边，时点、揭示水位及视角都约束投影', () => {
  const { repo } = fixture()
  repo.recordSource(source(1))
  expect(repo.publish(repo.claim('main', 20)!, text, [fact(), fact({ key: 'pov-secret', revealedAtSeq: 3, povEntityId: 'pov-lin' })], 21)).toBe('committed')
  repo.recordSource(source(2, { sourceId: 'c2', storySeq: 2 }))
  expect(repo.publish(repo.claim('main', 30)!, text, [fact({ value: '林昭', storyFromSeq: 2 })], 31)).toBe('committed')
  expect(repo.readFacts(scope(2))).toMatchObject([{ value: '周辞' }])
  expect(repo.readFacts(scope(2, { povEntityId: 'pov-lin', acceptedThroughSeq: 2 }))).toHaveLength(1)
  expect(repo.readFacts(scope(2, { povEntityId: 'pov-lin' }))).toHaveLength(2)
  expect(repo.listConflicts('main', 20)).toMatchObject([{ candidate: { value: '林昭' }, current: { value: '周辞' } }])
})

it('角色改名保留稳定引用，别名冲突和其他分支不可误认', () => {
  const { repo } = fixture()
  expect(repo.upsertEntity('main', 'char-1', 'character', '林昭', ['阿昭'])).toBe(true)
  expect(repo.upsertEntity('main', 'char-1', 'character', '林晚', ['阿昭'])).toBe(true)
  expect(repo.resolveCharacter('main', '林昭')).toBe('char-1')
  expect(repo.resolveCharacter('main', '林晚')).toBe('char-1')
  expect(repo.resolveCharacter('alternate', '林晚')).toBeNull()
  expect(repo.upsertEntity('main', 'char-2', 'character', '周辞', ['阿昭'])).toBe(true)
  expect(repo.resolveCharacter('main', '阿昭')).toBeNull()
})

it('人物证据在取条数上限前按稳定身份筛选，冲突裁决和撤稿沿用来源账本', () => {
  const { repo } = fixture()
  repo.upsertEntity('main', 'char-1', 'character', '林昭')
  repo.upsertEntity('main', 'char-2', 'character', '周辞')
  repo.recordSource(source(1))
  expect(repo.publish(repo.claim('main', 20)!, text, [fact({ entityId: 'char-1' })], 21)).toBe('committed')
  repo.recordSource(source(2, { sourceId: 'c2', storySeq: 2 }))
  expect(repo.publish(repo.claim('main', 30)!, text, [
    fact({ entityId: 'char-1', value: '林昭', storyFromSeq: 2 }),
    fact({ entityId: 'char-2', value: '另一人物', storyFromSeq: 2 }),
  ], 31)).toBe('committed')

  repo.upsertEntity('main', 'char-1', 'character', '林晚')
  expect(repo.readFacts(scope(2, { entityId: 'char-1', limit: 1 }))).toMatchObject([
    { entityId: 'char-1', value: '周辞', source: { revisionId: 'rev-1' } },
  ])
  expect(repo.listConflicts('main', 1, 'char-2')).toEqual([])
  const [{ candidate }] = repo.listConflicts('main', 1, 'char-1')
  expect(repo.resolveConflict('main', candidate.versionId, 'accept-candidate', 40)).toBe(true)
  expect(repo.readFacts(scope(2, { entityId: 'char-1' }))).toMatchObject([{ value: '林昭', authority: 'confirmed' }])
  repo.recordSource(source(3, { sourceId: 'c2', storySeq: 2, kind: 'withdrawn' }))
  expect(repo.readFacts(scope(3, { entityId: 'char-1' }))).toEqual([])
})

it('按章角色读取排除后文、草稿分支和其他视角，并复核原文及连接身份', async () => {
  const { repo } = fixture()
  repo.upsertEntity('main', 'guide', 'character', '向导', ['船工'])
  repo.upsertEntity('main', 'reader', 'character', '林昭')
  repo.upsertEntity('discarded', 'guide', 'character', '向导')
  repo.recordSource(source(1))
  expect(repo.publish(repo.claim('main', 20)!, text, [
    fact({ kind: 'state', entityId: 'guide', key: 'daily', value: '眼下仍是同伴' }),
    fact({ kind: 'knowledge', entityId: 'guide', key: 'private', value: '仅林昭知情', povEntityId: 'reader' }),
    fact({ kind: 'state', entityId: 'guide', key: 'reveal', value: '第三章揭示身份', revealedAtSeq: 3 }),
    fact({ kind: 'event', key: 'general', value: '没有人物身份的事实' }),
  ], 21)).toBe('committed')
  repo.recordSource(source(2, { storyBranchId: 'discarded', sourceId: 'draft-only' }))
  expect(repo.publish(repo.claim('discarded', 30)!, text, [
    fact({ entityId: 'guide', value: '废稿分支关系' }),
  ], 31)).toBe('committed')
  repo.recordSource(source(3, { sourceId: 'chapter-three', storySeq: 3 }))
  expect(repo.publish(repo.claim('main', 40)!, text, [
    fact({ entityId: 'guide', storyFromSeq: 3, value: '第三章最新状态' }),
  ], 41)).toBe('committed')
  const projectPath = '/book'
  let connectionToken = 'book-write-token'
  let sourceAvailable = true
  const reader: MemorySourceReader = {
    projectPath, scope: () => ({ projectId: 'test-project', storyBranchId: 'main', sourceWatermark: 3, connectionToken }),
    listChanges: async () => [], readCurrent: async () => sourceAvailable ? text : null,
    commitIfCurrent: async () => null, reconcile: async () => ({ next: null }),
  }
  const request = { projectPath, writeToken: connectionToken, characterName: '船工' }
  const earlier = await readStoryMemoryContext(repo, reader, 1, request)
  expect(earlier).toContain('眼下仍是同伴')
  for (const forbidden of ['仅林昭知情', '第三章揭示身份', '没有人物身份的事实', '废稿分支关系', '第三章最新状态']) {
    expect(earlier).not.toContain(forbidden)
  }
  expect(await readStoryMemoryContext(repo, reader, 1, { ...request, povEntityId: 'reader' })).toContain('仅林昭知情')
  expect(await readStoryMemoryContext(repo, reader, 3, request)).toContain('第三章最新状态')
  expect(await readStoryMemoryContext(repo, reader, 1, { ...request, characterName: '尚未登场' })).toBe('')
  sourceAvailable = false
  expect(await readStoryMemoryContext(repo, reader, 1, request)).toBe('')
  sourceAvailable = true
  connectionToken = 'reopened'
  expect(await readStoryMemoryContext(repo, reader, 1, request)).toBe('')
})

it('用 500 万字合成正文复验早期章节，记录角色上下文词元与读取时间', async () => {
  // 保留真实 SQL 与索引，批量播种在内存库中运行，减少平台文件同步噪声。
  const db = new DatabaseSync(':memory:')
  cleanup.push(() => db.close())
  migrateStoryMemory(db, 'test-project')
  const repo = new StoryMemoryRepository(db, 'test-project')
  repo.upsertEntity('main', 'guide', 'character', '向导')
  const body = '向导仍与众人同行。' + '海'.repeat(8_325)
  const bodies = new Map<number, string>()
  const chapters = 600
  for (let chapter = 1; chapter <= chapters; chapter++) {
    const chapterText = chapter === 540 ? '向导公开了终局身份。' + body : body
    bodies.set(chapter, chapterText)
    const receipt = source(chapter, { sourceId: `chapter-${chapter}`, storySeq: chapter, contentHash: sha(chapterText) })
    repo.recordSource(receipt)
    const excerpt = chapterText.slice(0, 11)
    expect(repo.publish(repo.claim('main', chapter * 10 + 1)!, chapterText, [
      fact({ kind: 'state', entityId: 'guide', key: `guide-state-${chapter}`, storyFromSeq: chapter,
        value: chapter === 540 ? '终局身份已公开' : `第 ${chapter} 章仍是同行者`,
        evidence: { quote: excerpt, startOffset: 0, endOffset: excerpt.length } }),
    ], chapter * 10 + 2)).toBe('committed')
  }
  const characters = [...bodies.values()].reduce((sum, value) => sum + value.length, 0)
  expect(characters).toBeGreaterThanOrEqual(5_000_000)
  const projectPath = '/long-book'
  const writeToken = 'long-book-current'
  const reader: MemorySourceReader = {
    projectPath, scope: () => ({ projectId: 'test-project', storyBranchId: 'main', sourceWatermark: chapters, connectionToken: writeToken }),
    listChanges: async () => [], readCurrent: async change => bodies.get(change.storySeq) ?? null,
    commitIfCurrent: async () => null, reconcile: async () => ({ next: null }),
  }
  const started = performance.now()
  const result = await readStoryMemoryContext(repo, reader, 100, { projectPath, writeToken, characterName: '向导' })
  const ms = performance.now() - started
  expect(result).toContain('第 100 章仍是同行者')
  expect(result).not.toMatch(/第 101 章|终局身份|第 600 章/)
  const tokens = encode(result).length
  console.info(`C2_FIXED_REPLAY characters=${characters} chapters=${chapters} chapter=101 tokens=${tokens} query_ms=${ms.toFixed(2)}`)
})

it('人工采纳冲突候选后撤回旧事实及其依赖，保留证据和裁决历史', () => {
  const { repo } = fixture()
  repo.recordSource(source(1))
  expect(repo.publish(repo.claim('main', 20)!, text, [fact()], 21)).toBe('committed')
  const first = repo.readFacts(scope(1))[0]
  repo.recordSource(source(2, { sourceId: 'c2', storySeq: 2 }))
  expect(repo.publish(repo.claim('main', 30)!, text, [fact({ key: 'clue.followup', dependencies: [first.versionId] }),
    fact({ value: '林昭' })], 31)).toBe('committed')
  const [{ candidate }] = repo.listConflicts('main', 20)
  expect(repo.resolveConflict('alternate', candidate.versionId, 'accept-candidate', 40)).toBe(false)
  expect(repo.resolveConflict('main', candidate.versionId, 'accept-candidate', 40)).toBe(true)
  expect(repo.readFacts(scope(2))).toMatchObject([{ value: '林昭', authority: 'confirmed', evidence: { quote } }])
  expect(repo.exportLedger('main').versions).toEqual(expect.arrayContaining([
    expect.objectContaining({ versionId: first.versionId, status: 'superseded' }),
    expect.objectContaining({ key: 'clue.followup', status: 'stale' }),
  ]))
})

it('冲突的原事实被撤回时仍可采纳新证据，不能选择已失效的版本', () => {
  const { repo } = fixture()
  repo.recordSource(source(1))
  repo.publish(repo.claim('main', 20)!, text, [fact()], 21)
  repo.recordSource(source(2, { sourceId: 'c2', storySeq: 2 }))
  repo.publish(repo.claim('main', 30)!, text, [fact({ value: '林昭' })], 31)
  const [{ candidate }] = repo.listConflicts('main', 20)
  repo.recordSource(source(3, { kind: 'withdrawn' }))
  expect(repo.listConflicts('main', 20)[0].current.status).toBe('stale')
  expect(repo.resolveConflict('main', candidate.versionId, 'keep-current', 40)).toBe(false)
  expect(repo.resolveConflict('main', candidate.versionId, 'accept-candidate', 41)).toBe(true)
})
