import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { FileChapterStore, MemoryChapterIndex, fileRevision } from '../../src/core'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { DraftRepository } from '../repositories/draft-repository'
import { openProjectStoryMemory } from '../story-memory/project'
import { refreshStoryMemorySources, runStoryMemoryJob } from '../story-memory/worker'
import { commitDatabaseDraft, commitDatabaseDraftFinalization } from './draft-write-service'
import { createFileDraftLifecycle } from './file-draft-lifecycle'
import { createFileMemorySource } from './memory-source-file'
import { captureSqliteMemorySource } from './memory-source-sqlite'

vi.mock('../database', () => ({ getProjectDb: vi.fn(), getCurrentProjectPath: vi.fn() }))
vi.mock('./draft-snapshot-service', () => ({ maybeCreateAutoSnapshot: vi.fn() }))
vi.mock('../utils/logger', () => ({ logger: { warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))

/** 使用真实文件 SQLite 与生产事务，避免测试依赖 Electron 原生二进制安装。 */
function connection(file: string) {
  const sqlite = new DatabaseSync(file)
  let sequence = 0
  return Object.assign(sqlite, { name: file, open: true, memory: false, transaction: <T>(run: () => T) => {
    const work = () => {
      const name = `test_scope_${++sequence}`
      sqlite.exec(`SAVEPOINT ${name}`)
      try {
        const result = run()
        sqlite.exec(`RELEASE ${name}`)
        return result
      } catch (error) {
        sqlite.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
        throw error
      }
    }
    return Object.assign(work, { immediate: work })
  } }) as unknown as Database.Database
}

function enableWorksets(root: string, projectId: string) {
  const memory = openProjectStoryMemory(root, projectId, true)!
  try { memory.enable() }
  finally { memory.close() }
}

function draftWorksets(root: string, conversationId: string) {
  const memory = new DatabaseSync(join(root, '.novelforge', 'memory-v2', 'memory.db'), { readOnly: true })
  try {
    return memory.prepare('SELECT status, snapshot_json AS snapshot FROM memory_worksets WHERE conversation_id=? ORDER BY id')
      .all(conversationId).map(row => ({ status: row.status, snapshot: JSON.parse(String(row.snapshot)) }))
  } finally { memory.close() }
}

it('SQLite 正式稿事务登记来源，草稿合并隔离，改名、写入中断和撤回可对账', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nf-memory-sqlite-'))
  const data = join(root, '.novelforge')
  await mkdir(data)
  const file = join(data, 'vela.db')
  const db = connection(file)
  let reopened: Database.Database | undefined
  try {
    vi.mocked(getProjectDb).mockReturnValue(db)
    vi.mocked(getCurrentProjectPath).mockReturnValue(root)
    db.exec(`CREATE TABLE contents (id INTEGER PRIMARY KEY, body TEXT, updated_at INTEGER);
      CREATE TABLE drafts (id INTEGER PRIMARY KEY, chapter_number INTEGER, version INTEGER,
        status TEXT, source TEXT, content_id INTEGER, word_count INTEGER, created_at INTEGER,
        updated_at INTEGER, content_hash TEXT, last_auto_snapshot_at INTEGER, branch_id INTEGER);
      CREATE TABLE blueprints (chapter_number INTEGER PRIMARY KEY, title TEXT, volume_number INTEGER);
      INSERT INTO blueprints VALUES (1, '旧章名', 1), (2, '第二章', 2);
      INSERT INTO contents VALUES (1, '正式候选甲', 100), (2, '试验分支', 100), (3, '主线工作稿', 100), (4, '章节乙', 100);
      INSERT INTO drafts VALUES
        (1, 1, 1, 'draft', 'write', 1, 3, 100, 100, '', 0, NULL),
        (2, 1, 8, 'finalized', 'write', 2, 3, 100, 100, '', 0, 1),
        (3, 1, 2, 'revised', 'rewrite', 3, 3, 100, 100, '', 0, NULL),
        (4, 2, 1, 'draft', 'write', 4, 3, 100, 100, '', 0, NULL);`)
    const finalize = (id: number, content: string, number = 1) => commitDatabaseDraftFinalization({
      draftId: id, chapterNumber: number, projectPath: root, expectedContent: content, wordCount: 4,
    })

    expect(captureSqliteMemorySource()).toBeNull()
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='memory_story_source_outbox'").get()).toBeUndefined()
    const reader = captureSqliteMemorySource(true)!
    enableWorksets(root, reader.scope().projectId)
    expect(await reader.listChanges(0, 10)).toEqual([])
    expect(commitDatabaseDraft({ draftId: 1, content: '正式候选乙', wordCount: 3, actor: 'user' }).success).toBe(true)
    expect(commitDatabaseDraft({ draftId: 1, content: '正式候选甲', wordCount: 3, actor: 'user' }).success).toBe(true)
    const sqliteWorksets = draftWorksets(root, 'sqlite-editor:1')
    expect(sqliteWorksets.map(row => row.status)).toEqual(['archived', 'active'])
    expect(sqliteWorksets[1].snapshot).toMatchObject({
      sources: [{ kind: 'draft', sourceId: '1', contentHash: fileRevision('正式候选甲') }],
      receipts: [{ kind: 'draft', receiptId: expect.stringMatching(/^sqlite-draft:1:[a-f0-9]{64}$/) }],
    })
    expect(await reader.listChanges(0, 10)).toEqual([])
    expect(finalize(1, '过时正文').conflict).toBe(true)
    expect(draftWorksets(root, 'sqlite-editor:1').at(-1)?.status).toBe('active')
    expect(finalize(1, '正式候选甲').success).toBe(true)
    expect(draftWorksets(root, 'sqlite-editor:1').map(row => row.status)).toEqual(['archived', 'archived'])
    const [accepted] = await reader.listChanges(0, 10)
    expect(accepted).toMatchObject({ kind: 'accepted', storySeq: 1, volumeId: 'volume-1', contentHash: fileRevision('正式候选甲') })
    expect(await reader.readCurrent(accepted)).toBe('正式候选甲')
    expect(finalize(1, '正式候选甲').alreadyFinalized).toBe(true)
    expect(await reader.listChanges(0, 10)).toEqual([accepted])

    db.exec("UPDATE blueprints SET title = '新章名', volume_number = 5 WHERE chapter_number = 1")
    expect(await reader.readCurrent(accepted)).toBeNull()
    expect(await reader.commitIfCurrent(accepted, vi.fn())).toBeNull()
    await reader.reconcile()
    const [renamed] = await reader.listChanges(accepted.sourceEventSeq, 10)
    expect(renamed).toMatchObject({ kind: 'accepted', sourceId: accepted.sourceId, volumeId: 'volume-5', contentHash: accepted.contentHash })
    expect(renamed.revisionId).not.toBe(accepted.revisionId)
    expect(await reader.commitIfCurrent(renamed, text => text)).toBe('正式候选甲')

    // 来源附属写入失败时正文仍定稿，启动补登沿用同一持久身份与作用域。
    db.exec("CREATE TRIGGER block_memory_outbox BEFORE INSERT ON memory_story_source_outbox BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
    expect(finalize(4, '章节乙', 2).success).toBe(true)
    expect(await reader.listChanges(renamed.sourceEventSeq, 10)).toEqual([])
    db.exec('DROP TRIGGER block_memory_outbox')
    reopened = connection(file)
    vi.mocked(getProjectDb).mockReturnValue(reopened)
    await expect(reader.listChanges(0, 10)).rejects.toThrow('connection changed')
    const current = captureSqliteMemorySource()!
    expect(current.scope().projectId).toBe(accepted.projectId)
    expect(await current.reconcile(0, 1)).toEqual({ next: 1 })
    expect(await current.reconcile(1, 1)).toEqual({ next: 2 })
    expect(await current.reconcile(2, 1)).toEqual({ next: null })
    const [recovered] = await current.listChanges(renamed.sourceEventSeq, 10)
    expect(await current.readCurrent(recovered)).toBe('章节乙')
    DraftRepository.updateStatus(1, 'draft')
    const [withdrawn] = await current.listChanges(recovered.sourceEventSeq, 10)
    expect(withdrawn).toMatchObject({ kind: 'withdrawn', sourceId: accepted.sourceId })
    expect(await current.commitIfCurrent(renamed, vi.fn())).toBeNull()
    expect(await current.commitIfCurrent(withdrawn, () => 'withdrawn')).toBe('withdrawn')
    expect(finalize(1, '正式候选甲').success).toBe(true)
    const [acceptedAgain] = await current.listChanges(withdrawn.sourceEventSeq, 10)
    expect(acceptedAgain).toMatchObject({ kind: 'accepted', sourceId: renamed.sourceId, contentHash: renamed.contentHash })
    expect(acceptedAgain.revisionId).not.toBe(renamed.revisionId)
    expect(await current.readCurrent(acceptedAgain)).toBe('正式候选甲')
    const memory = openProjectStoryMemory(root, accepted.projectId)!
    try {
      await refreshStoryMemorySources(memory, current)
      await refreshStoryMemorySources(memory, current)
      expect(memory.watermark('main')).toBe(acceptedAgain.sourceEventSeq)
      const result = await runStoryMemoryJob(memory, current, async () => {
        DraftRepository.updateStatus(4, 'draft')
        return JSON.stringify({ facts: [{ kind: 'event', key: 'chapter.two', value: '章节乙', quote: '章节乙' }] })
      })
      expect(result).toEqual({ status: 'obsolete' })
      expect(memory.exportLedger('main').versions).toEqual([])
      await refreshStoryMemorySources(memory, current)
      expect(await runStoryMemoryJob(memory, current, async () => JSON.stringify({ facts: [
        { kind: 'event', key: 'chapter.one', value: '正式候选甲', quote: '正式候选甲' },
      ] }))).toEqual({ status: 'committed' })
      expect(memory.exportLedger('main').versions).toMatchObject([{ status: 'active', source: { revisionId: acceptedAgain.revisionId } }])
    } finally { memory.close() }
  } finally {
    reopened?.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('文件项目等待保留库发出完成回执，外部正文变化后拒绝旧候选', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nf-memory-file-'))
  const db = connection(join(root, 'retained.db'))
  try {
    db.exec(`CREATE TABLE drafts (id INTEGER PRIMARY KEY, content_id INTEGER, chapter_number INTEGER, branch_id INTEGER, status TEXT);
      CREATE TABLE contents (id INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE draft_snapshots (id INTEGER PRIMARY KEY, content_id INTEGER);
      CREATE TABLE draft_branches (id INTEGER PRIMARY KEY);`)
    const projectId = 'file-project'
    const repo = await FileChapterStore.open({ projectPath: root, projectId, index: new MemoryChapterIndex() })
    let current = true
    const assertCurrent = () => { if (!current) throw new Error('file session changed') }
    const source = createFileMemorySource({ projectId, projectPath: root, repo, token: 'fixture-session',
      assertCurrent, assertCandidate: async () => {}, withDb: run => run(db) })
    enableWorksets(root, projectId)
    const lifecycle = createFileDraftLifecycle(db, repo, projectId, [], assertCurrent, root)
    const created = await lifecycle.commit({ kind: 'create', chapterId: 'ch_12345678', number: 1,
      title: '正式章节', content: '这段正文已经保存。', createdAt: '2026-11-29T08:00:00Z' })
    const workset = () => draftWorksets(root, 'file-editor:ch_12345678')
    expect(workset()).toMatchObject([{ status: 'active', snapshot: { sources: [{ revisionId: created.revision }],
      receipts: [{ kind: 'draft', receiptId: expect.stringMatching(/^[a-f0-9]{64}$/) }] } }])
    const stagedId = await lifecycle.stageRevision('ch_12345678', created.revision, 'fixture-offer', text => `${text}修订。`, assertCurrent)
    const stagedWorkset = () => draftWorksets(root, `file-editor:ch_12345678:staged:${stagedId}`)
    expect(stagedWorkset()).toMatchObject([{ status: 'active', snapshot: {
      sources: [{ sourceId: `ch_12345678:staged:${stagedId}` }, { sourceId: 'ch_12345678', revisionId: created.revision }],
      receipts: [{ kind: 'draft', receiptId: `file-stage:${stagedId}` }],
    } }])
    expect(await source.listChanges(0, 10)).toEqual([])
    const revised = await lifecycle.commit({ kind: 'merge', chapterId: 'ch_12345678', expectedRevision: created.revision,
      revisionId: stagedId, proposalHash: fileRevision('这段正文已经保存。修订。') })
    expect(workset().at(-1)?.status).toBe('active')
    expect(await source.listChanges(0, 10)).toEqual([])
    db.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON file_draft_states BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
    await expect(lifecycle.commit({ kind: 'finalize', chapterId: 'ch_12345678', expectedRevision: revised.revision })).rejects.toThrow('interrupted')
    expect(workset().at(-1)?.status).toBe('active')
    expect(await source.listChanges(0, 10)).toEqual([])
    await source.reconcile()
    expect(await source.listChanges(0, 10)).toEqual([])
    db.exec('DROP TRIGGER interrupt')
    expect((await lifecycle.recover())?.status).toBe('committed')
    expect(workset().at(-1)?.status).toBe('archived')
    expect(['archived', 'stale']).toContain(stagedWorkset().at(-1)?.status)
    const [accepted] = await source.listChanges(0, 10)
    expect(accepted).toMatchObject({ kind: 'accepted', sourceId: 'ch_12345678' })
    expect(await source.readCurrent(accepted)).toBe('这段正文已经保存。修订。')
    const finalized = (await repo.readCurrentChapterAt(1))!
    const memory = openProjectStoryMemory(root, projectId)!
    try {
      await refreshStoryMemorySources(memory, source)
      const result = await runStoryMemoryJob(memory, source, async () => {
        await repo.save({ ...finalized.chapter, content: '外部修改尚未定稿。' }, { expectedRevision: finalized.revision })
        return JSON.stringify({ facts: [{ kind: 'event', key: 'chapter.file', value: '这段正文已经保存', quote: '这段正文已经保存' }] })
      })
      expect(result).toEqual({ status: 'obsolete' })
      expect(memory.exportLedger('main').versions).toEqual([])
    } finally { memory.close() }
    expect(await source.commitIfCurrent(accepted, vi.fn())).toBeNull()
    await source.reconcile()
    const [withdrawn] = await source.listChanges(accepted.sourceEventSeq, 10)
    expect(withdrawn).toMatchObject({ kind: 'withdrawn', sourceId: accepted.sourceId })
    expect(await source.commitIfCurrent(withdrawn, () => 'withdrawn')).toBe('withdrawn')

    // 暂停后台扫旧章，实际文件编辑器仍可发布新稿与正式回执。
    let entered!: () => void
    let proceed!: () => void
    const enteredScan = new Promise<void>(resolve => { entered = resolve })
    const releaseScan = new Promise<void>(resolve => { proceed = resolve })
    const readChapter = repo.readCurrentChapterAt.bind(repo)
    const holdScan = vi.spyOn(repo, 'readCurrentChapterAt').mockImplementationOnce(async number => {
      entered()
      await releaseScan
      return readChapter(number)
    })
    const scan = source.reconcile()
    try {
      await enteredScan
      const next = await lifecycle.commit({ kind: 'create', chapterId: 'ch_12345679', number: 2,
        title: '下章', content: '码头上还亮着灯。', createdAt: '2026-11-30T08:00:00Z' })
      await lifecycle.commit({ kind: 'finalize', chapterId: 'ch_12345679', expectedRevision: next.revision })
      expect(await source.listChanges(withdrawn.sourceEventSeq, 10))
        .toMatchObject([{ sourceId: 'ch_12345679', kind: 'accepted' }])
    } finally { proceed(); await scan; holdScan.mockRestore() }

    current = false
    await expect(source.commitIfCurrent(withdrawn, vi.fn())).rejects.toThrow('file session changed')
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
