import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

vi.mock('../database', () => ({ getProjectDb: vi.fn(), getCurrentProjectPath: () => '/project' }))
vi.mock('./draft-snapshot-service', () => ({ maybeCreateAutoSnapshot: vi.fn() }))
vi.mock('../utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
import { getProjectDb } from '../database'
import { maybeCreateAutoSnapshot } from './draft-snapshot-service'
import { commitDatabaseDraft, commitDatabaseDraftFinalization, commitDatabaseFinalizedUnderline, databaseWritingReview } from './draft-write-service'
import { DraftRepository } from '../repositories/draft-repository'
import { RevisionRepository } from '../repositories/revision-repository'
import { mergeDatabaseRevision } from './revision-merge-service'
import { captureProjectWriteScope } from './project-write-scope'
import { PostProcessRepository } from '../repositories/post-process-repository'

let db: DatabaseSync
let savepoint = 0
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
beforeEach(() => {
  vi.clearAllMocks()
  db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE contents (id INTEGER PRIMARY KEY, body TEXT, updated_at INTEGER);
    CREATE TABLE drafts (id INTEGER PRIMARY KEY, chapter_number INTEGER, version INTEGER,
    status TEXT, source TEXT, content_id INTEGER, word_count INTEGER, created_at INTEGER,
    updated_at INTEGER, content_hash TEXT, last_auto_snapshot_at INTEGER, branch_id INTEGER);
    CREATE TABLE draft_snapshots (id INTEGER PRIMARY KEY, chapter_number INTEGER, draft_id INTEGER,
    branch_id INTEGER, label TEXT, kind TEXT, content_id INTEGER, content_hash TEXT, word_count INTEGER, created_by TEXT);
    CREATE TABLE revisions (id INTEGER PRIMARY KEY, base_draft_id INTEGER, revision_index INTEGER, revision_type TEXT,
      status TEXT DEFAULT 'pending', user_prompt TEXT, content_id INTEGER, word_count INTEGER, review_source_id INTEGER,
      merged_to_draft_id INTEGER, updated_at INTEGER, created_at INTEGER);
    CREATE TABLE post_process_runs (id TEXT PRIMARY KEY, trigger_source_type TEXT, trigger_source_id TEXT,
      source_label TEXT, all_critical_passed INTEGER DEFAULT 0, created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
    CREATE TABLE post_process_steps (id INTEGER PRIMARY KEY, run_id TEXT, step_key TEXT, label TEXT, critical INTEGER,
      ok INTEGER DEFAULT 0, attempt_count INTEGER DEFAULT 0, completed_at INTEGER, last_attempt_at INTEGER, error_msg TEXT);
    INSERT INTO contents VALUES (1, 'old', 100);
    INSERT INTO drafts VALUES (1, 1, 1, 'draft', 'write', 1, 3, 100, 100, '${hash('old')}', 0, NULL);`)
  const connection = Object.assign(db, { transaction: <T>(work: () => T) => {
    const execute = () => {
      const name = `test_tx_${++savepoint}`
      db.exec(`SAVEPOINT ${name}`)
      try { const result = work(); db.exec(`RELEASE ${name}`); return result }
      catch (error) { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); throw error }
    }
    return Object.assign(execute, { immediate: execute })
  } })
  vi.mocked(getProjectDb).mockReturnValue(connection as unknown as NonNullable<ReturnType<typeof getProjectDb>>)
})
afterEach(() => { db.close() })

test('agent writes snapshot and正文 in one transaction', () => {
  const result = commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent', expectedHash: hash('old'), expectedUpdatedAt: 100 })
  expect(result.success).toBe(true)
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('new')
  expect(db.prepare('SELECT c.body FROM draft_snapshots s JOIN contents c ON c.id=s.content_id').get()?.body).toBe('old')
})
test('stale CAS and finalized agent edits do not create snapshots or mutate content', () => {
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent', expectedHash: 'stale', expectedUpdatedAt: 100 }).conflict).toBe(true)
  db.exec("UPDATE drafts SET status='finalized'")
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent', expectedHash: hash('old'), expectedUpdatedAt: 100 }).error).toBe('draft-finalized-readonly')
  expect(db.prepare('SELECT COUNT(*) n FROM draft_snapshots').get()?.n).toBe(0)
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('old')
})
test('content update failure rolls back the pre-agent snapshot too', () => {
  db.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON drafts BEGIN SELECT RAISE(ABORT, 'disk error'); END")
  expect(() => commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent', expectedHash: hash('old'), expectedUpdatedAt: 100 })).toThrow('disk error')
  expect(db.prepare('SELECT COUNT(*) n FROM draft_snapshots').get()?.n).toBe(0)
  expect(db.prepare('SELECT COUNT(*) n FROM contents').get()?.n).toBe(1)
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('old')
})
test('late CAS rejection rolls back its pre-agent snapshot', () => {
  const apply = vi.spyOn(DraftRepository, 'applyContentIfUnchanged').mockReturnValue({ ok: false, conflict: true, currentHash: 'newer', currentUpdatedAt: 200 })
  try {
    expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent', expectedHash: hash('old'), expectedUpdatedAt: 100 })).toMatchObject({ success: false, conflict: true, currentHash: 'newer' })
    expect(db.prepare('SELECT COUNT(*) n FROM draft_snapshots').get()?.n).toBe(0)
  } finally { apply.mockRestore() }
})
test('user writes keep auto-snapshot failure nonblocking and missing drafts fail', () => {
  vi.mocked(maybeCreateAutoSnapshot).mockImplementation(() => { throw new Error('snapshot unavailable') })
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'user' }).success).toBe(true)
  expect(commitDatabaseDraft({ draftId: 99, content: 'new', wordCount: 3, actor: 'user' }).error).toBe('draft-not-found')
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('new')
})
test('malformed writes never alter draft content', () => {
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: -1, actor: 'user' })).toEqual({ success: false, error: 'invalid-draft-write' })
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent' })).toEqual({ success: false, error: 'invalid-draft-write' })
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('old')
})
test('disconnected writes never report success', () => {
  vi.mocked(getProjectDb).mockReturnValue(null)
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'user' }).success).toBe(false)
})

test.each(['finalized', 'archived'])('manual and agent content writes respect %s status', status => {
  db.prepare('UPDATE drafts SET status=? WHERE id=1').run(status)
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'user' })).toEqual({
    success: false, error: 'draft-finalized-readonly',
  })
  expect(commitDatabaseDraft({ draftId: 1, content: 'new', wordCount: 3, actor: 'agent', expectedHash: hash('old'), expectedUpdatedAt: 100 }).success).toBe(false)
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('old')
})

const finalization = { draftId: 1, chapterNumber: 1, projectPath: '/project', expectedContent: 'old', wordCount: 4 }

test('finalizes the saved body once and rejects a different project, chapter or body', () => {
  expect(commitDatabaseDraftFinalization({ ...finalization, projectPath: '/other' }).success).toBe(false)
  expect(commitDatabaseDraftFinalization({ ...finalization, chapterNumber: 2 }).success).toBe(false)
  expect(commitDatabaseDraftFinalization({ ...finalization, expectedContent: 'stale' }).conflict).toBe(true)
  expect(commitDatabaseDraftFinalization(finalization)).toEqual({ success: true })
  expect(db.prepare('SELECT status, word_count, content_id FROM drafts WHERE id=1').get()).toEqual({
    status: 'finalized', word_count: 4, content_id: 1,
  })
  expect(db.prepare('SELECT body, updated_at FROM contents WHERE id=1').get()).toEqual({ body: 'old', updated_at: 100 })
  expect(commitDatabaseDraftFinalization(finalization)).toEqual({ success: true, alreadyFinalized: true })
  expect(maybeCreateAutoSnapshot).toHaveBeenCalledOnce()
})


test('新版定稿拒绝错稿、旧报告和已撤销授权，同一回执不重复提交', () => {
  const scope = { projectPath: '/project', writeToken: captureProjectWriteScope().token, draftId: 1 }
  const { snapshot } = databaseWritingReview(scope, { kind: 'read' })
  const manual = databaseWritingReview(scope, { kind: 'manual', revision: snapshot.target.revision, evidenceHash: snapshot.evidenceHash })
  const reportId = manual.report!.id
  const approve = () => databaseWritingReview(scope, { kind: 'authorize', reportId, revision: snapshot.target.revision }).authorizationId!
  const authorizationId = approve()
  expect(commitDatabaseDraftFinalization({ ...finalization, writeToken: scope.writeToken })).toMatchObject({ success: false, error: 'writing-review-required' })
  expect(commitDatabaseDraftFinalization({ ...finalization, draftId: 2, writeToken: scope.writeToken, review: { reportId, authorizationId } }).success).toBe(false)
  databaseWritingReview(scope, { kind: 'revoke', authorizationId })
  expect(commitDatabaseDraftFinalization({ ...finalization, writeToken: scope.writeToken, review: { reportId, authorizationId } }).success).toBe(false)
  const input = { ...finalization, writeToken: scope.writeToken, review: { reportId, authorizationId: approve() },
    postProcess: [{ key: 'kb_import', label: '导入知识库', critical: true }] }
  db.exec("UPDATE drafts SET updated_at=200 WHERE id=1")
  expect(commitDatabaseDraftFinalization(input)).toMatchObject({ success: false, error: 'writing-review-required' })
  db.exec("UPDATE drafts SET updated_at=100 WHERE id=1")
  db.exec("CREATE TABLE project_core (setting TEXT); INSERT INTO project_core VALUES ('changed world rule')")
  expect(commitDatabaseDraftFinalization(input)).toMatchObject({ success: false, error: 'writing-review-required' })
  db.exec("DROP TABLE project_core")
  const result = commitDatabaseDraftFinalization(input)
  expect(result).toMatchObject({ success: true, postProcessRunId: expect.any(String) })
  expect(PostProcessRepository.getLatestRun('chapter_finalize', '1')).toMatchObject({ id: result.postProcessRunId, allCriticalPassed: false })
  expect(commitDatabaseDraftFinalization(input)).toEqual({ success: true, alreadyFinalized: true })
  expect(db.prepare('SELECT COUNT(*) n FROM post_process_runs').get()?.n).toBe(1)
  PostProcessRepository.markStepOk(result.postProcessRunId!, 'kb_import')
  expect(PostProcessRepository.getLatestRun('chapter_finalize', '1')?.allCriticalPassed).toBe(true)
  expect(maybeCreateAutoSnapshot).toHaveBeenCalledTimes(1)
})

test('同一章并发另存的占号在写事务内分配，两个回执保持独立', () => {
  const operationId = 'a'.repeat(64)
  const creation = { chapterNumber: 1, version: 2, allocateVersion: true, source: 'write' as const, content: 'A', wordCount: 1, operationId }
  const one = DraftRepository.create(creation)
  const two = DraftRepository.create({ chapterNumber: 1, version: 2, allocateVersion: true, source: 'rewrite', content: 'B', wordCount: 1 })
  expect(one).not.toBe(two)
  expect(DraftRepository.getFull(one)).toMatchObject({ version: 2, content: 'A' })
  expect(DraftRepository.getFull(two)).toMatchObject({ version: 3, content: 'B' })
  expect(DraftRepository.getCreationReceipt(operationId)).toMatchObject({ draftId: one, contentHash: hash('A') })
  expect(DraftRepository.create({ ...creation, content: '并发重试的响应' })).toBe(one)
  expect(DraftRepository.getFull(one)?.content).toBe('A')
  expect(DraftRepository.listByChapter(1)).toHaveLength(3)
})
test('自审提案可按同一操作回执重试，底稿编辑后拒绝合并', () => {
  const operationId = 'b'.repeat(64)
  const proposal = { baseDraftId: 1, revisionIndex: 1, revisionType: 'review-fix' as const, content: 'candidate', wordCount: 1,
    source: { operationId, expectedHash: hash('old'), expectedUpdatedAt: 100 } }
  const revisionId = RevisionRepository.create(proposal)
  expect(RevisionRepository.create({ ...proposal, content: 'different retry' })).toBe(revisionId)
  expect(RevisionRepository.getFull(revisionId)?.content).toBe('candidate')
  expect(DraftRepository.getFull(1)?.content).toBe('old')
  expect(commitDatabaseDraft({ draftId: 1, content: 'edited', wordCount: 1, actor: 'user' }).success).toBe(true)
  expect(() => RevisionRepository.create(proposal)).toThrow('revision-base-changed')
  expect(mergeDatabaseRevision({ projectPath: '/project', draftId: 1, revisionId, chapterNumber: 1,
    expectedContent: 'edited', content: 'candidate', wordCount: 1 }).success).toBe(false)
  expect(DraftRepository.getFull(1)?.content).toBe('edited')
})
test('a rejected final status leaves the saved body and metadata intact', () => {
  db.exec("CREATE TRIGGER reject_finalized BEFORE UPDATE OF status ON drafts BEGIN SELECT RAISE(ABORT, 'status rejected'); END")
  expect(commitDatabaseDraftFinalization(finalization)).toMatchObject({ success: false, error: expect.stringContaining('status rejected') })
  expect(db.prepare('SELECT status, word_count, content_id FROM drafts WHERE id=1').get()).toEqual({
    status: 'draft', word_count: 3, content_id: 1,
  })
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('old')
  expect(maybeCreateAutoSnapshot).not.toHaveBeenCalled()
})

test('rejects a finalization from a replaced connection at the same path', () => {
  const previous = captureProjectWriteScope()
  vi.mocked(getProjectDb).mockReturnValue({} as NonNullable<ReturnType<typeof getProjectDb>>)
  expect(commitDatabaseDraftFinalization({ ...finalization, writeToken: previous.token })).toEqual({
    success: false, error: 'project-scope-changed',
  })
  expect(db.prepare('SELECT status FROM drafts WHERE id=1').get()?.status).toBe('draft')
})

test('正式稿只保存匹配当前正文的下划线标记，保留定稿状态、字数和内容身份', () => {
  db.exec("UPDATE drafts SET status='finalized'")
  const command = { projectPath: '/project', draftId: 1, expectedContent: 'old', content: '<u>old</u>' }
  expect(commitDatabaseFinalizedUnderline({ ...command, projectPath: '/other' }).success).toBe(false)
  expect(commitDatabaseFinalizedUnderline({ ...command, writeToken: 'stale' }).success).toBe(false)
  expect(commitDatabaseFinalizedUnderline({ ...command, content: '`<u>old</u>`' }).success).toBe(false)
  expect(commitDatabaseFinalizedUnderline({ ...command, content: '<u>new</u>' }).success).toBe(false)
  expect(commitDatabaseFinalizedUnderline(command)).toEqual({ success: true, chapterNumber: 1 })
  expect(db.prepare('SELECT body FROM contents WHERE id=1').get()?.body).toBe('<u>old</u>')
  expect(db.prepare('SELECT status, word_count, content_id, content_hash FROM drafts WHERE id=1').get()).toEqual({
    status: 'finalized', word_count: 3, content_id: 1, content_hash: hash('<u>old</u>'),
  })
  expect(commitDatabaseFinalizedUnderline(command)).toMatchObject({ success: false, conflict: true })
  expect(commitDatabaseFinalizedUnderline({ ...command, expectedContent: '<u>old</u>', content: 'old' }).success).toBe(true)
  db.exec("UPDATE drafts SET status='archived'")
  expect(commitDatabaseFinalizedUnderline(command).success).toBe(false)
})

const rehearsal = {
  id: 'branch', closed: true, turns: [
    { id: 'a', status: 'answered', text: '问', reply: '答' },
    { id: 'b', status: 'skipped', text: '再问' },
    { id: 'c', status: 'pending', text: '待答' },
  ],
} as unknown as import('../../src/shared/tavern').TavernTable
const selection = { tableId: 'branch', keys: ['b/text', 'a/reply'], excerpt: '答\n再问',
  target: { draftId: 1, expectedHash: hash('old'), expectedUpdatedAt: 100 } }

test('收桌后按时间线保留出处，提案只写一次，改稿后重试也能找回', async () => {
  const { transferTavern, tavernHistory } = await import('./tavern-transfer')
  expect(tavernHistory('branch')).toEqual([])
  const saved = transferTavern(rehearsal, selection)!
  expect(saved.keys).toEqual(['a/reply', 'b/text'])
  expect(RevisionRepository.getFull(saved.proposalId!)?.content).toBe('old\n\n答\n再问')
  expect(DraftRepository.getFull(1)?.content).toBe('old')
  db.exec('UPDATE drafts SET updated_at=101')
  expect(transferTavern(rehearsal, selection)).toEqual(saved)
  expect(tavernHistory('branch')).toEqual([saved])
  expect(tavernHistory('other')).toEqual([])
  expect(RevisionRepository.listByDraft(1)).toHaveLength(1)
})

test('酒馆拒绝过期基线、定稿、错桌、重复或伪造选段，灵感不写正文', async () => {
  const { transferTavern } = await import('./tavern-transfer')
  for (const change of [{ tableId: 'other' }, { excerpt: '替换' }, { keys: ['a/text', 'a/text'] }, { keys: ['c/text'], excerpt: '待答' }]) {
    expect(() => transferTavern(rehearsal, { ...selection, ...change })).toThrow()
  }
  db.exec('UPDATE drafts SET updated_at=101')
  expect(transferTavern(rehearsal, selection)).toBeNull()
  db.exec("UPDATE drafts SET updated_at=100,status='finalized'")
  expect(transferTavern(rehearsal, selection)).toBeNull()
  const idea = transferTavern(rehearsal, { ...selection, target: null })
  expect(idea?.proposalId).toBeNull()
  expect(RevisionRepository.listByDraft(1)).toEqual([])
  expect(DraftRepository.getFull(1)?.content).toBe('old')
})

test('出处写入失败同时回滚提案和修稿回执', async () => {
  const { transferTavern } = await import('./tavern-transfer')
  transferTavern(rehearsal, { ...selection, target: null })
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON tavern_receipts BEGIN SELECT RAISE(ABORT, 'disk error'); END")
  expect(() => transferTavern(rehearsal, selection)).toThrow('disk error')
  expect(RevisionRepository.listByDraft(1)).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM contents').get()?.n).toBe(1)
})

test('来源架比较只认可已合并基线，双改保留三份，创建和重试不写草稿', async () => {
  const { compareSource } = await import('./publication-compare')
  const contents = ['远端原文', '远端改稿']
  const shelf = {
    version: (id: string) => ({ book: { key: 'book', binding: { kind: 'wordpress' } },
      entry: { id: 'chapter' }, hash: hash(contents[Number(id)]) }) as import('../../src/shared/publication-pull').SourceVersion,
    read: (key: string) => contents.find(text => hash(text) === key)!,
  }
  const original = { type: 'propose', id: '0', draftId: 1, expectedHash: hash('old'), expectedUpdatedAt: 100 } as const
  const { proposalId } = compareSource(shelf, original)
  if (!proposalId) throw new Error('缺少来源提案')
  expect(compareSource(shelf, original).proposalId).toBe(proposalId)
  const query = { type: 'compare', id: '1', draftId: 1 } as const
  expect(compareSource(shelf, query).comparison?.baseline).toBeUndefined()
  expect(DraftRepository.getFull(1)?.content).toBe('old')
  db.prepare("UPDATE revisions SET status='merged',merged_to_draft_id=1,updated_at=102 WHERE id=?").run(proposalId)
  db.prepare("UPDATE drafts SET updated_at=103,content_hash=? WHERE id=1").run(hash('本地改稿'))
  db.prepare('UPDATE contents SET body=? WHERE id=1').run('本地改稿')
  expect(compareSource(shelf, query)).toMatchObject({ body: '远端改稿', comparison: {
    local: '本地改稿', baseline: '远端原文', conflict: true,
  } })
  expect(compareSource(shelf, { ...original, id: '1' }).issue).toBe('stale')
  expect(DraftRepository.getFull(1)?.content).toBe('本地改稿')
  const reference = { ...shelf, version: (id: string) => ({ ...shelf.version(id), book: { ...shelf.version(id).book,
    binding: { kind: 'atom', subscription: 'ref' } as const } }) }
  expect(compareSource(reference, query).issue).toBe('permission')
})
