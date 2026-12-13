import { fileRevision, type Chapter, type FileChapterStore, type StoredChapter } from '../../src/core'
import type Database from 'better-sqlite3'
import { setTimeout } from 'node:timers/promises'
import { MemorySourceJournal, matchesMemorySourceRevision, type MemorySourceChange, type MemorySourceDescriptor } from './memory-source-journal'
import { MAIN_STORY_BRANCH, readMemoryCharacterIdentities, validateReconcileRange, type MemorySourceReader } from './memory-source-reader'
import { storyMemoryExists } from '../story-memory/project'
import { retrievalTrackingExists } from '../retrieval/project'

type FileSourceSession = {
  projectPath: string
  projectId: string
  token: string
  repo: Pick<FileChapterStore, 'list' | 'readCurrentChapterAt' | 'withCommitLock' | 'isCommitLocked'>
  assertCurrent(): void
  assertCandidate(): Promise<void>
  withDb<T>(run: (db: Database.Database) => T): T
}

const sessions = new Map<number, FileSourceSession>()

export function registerFileMemorySourceSession(senderId: number, session: FileSourceSession | null): void {
  if (session) sessions.set(senderId, session)
  else sessions.delete(senderId)
}

export function captureFileMemorySource(senderId: number, token?: string, create = false): MemorySourceReader | null {
  const session = sessions.get(senderId)
  if (!session || (token !== undefined && token !== session.token)
    || (!create && !storyMemoryExists(session.projectPath) && !retrievalTrackingExists(session.projectPath))) return null
  return createFileMemorySource({ ...session, assertCurrent() {
    if (sessions.get(senderId) !== session) throw new Error('File memory source connection changed')
    session.assertCurrent()
  } })
}

function describeFileSource(chapter: Chapter, revision: string): MemorySourceDescriptor {
  const volume = chapter.metadata?.volumeNumber ?? chapter.metadata?.volume_number
  return { sourceId: chapter.id, revisionId: revision, contentHash: fileRevision(chapter.content), storySeq: chapter.number,
    ...(Number.isSafeInteger(volume) && Number(volume) > 0 ? { volumeId: `volume-${volume}` } : {}) }
}

/** 文件正文发布后，在保留库确认状态和已完成回执的同一个事务登记事件。 */
export function recordFileMemoryChapter(db: ConstructorParameters<typeof MemorySourceJournal>[0], chapter: Chapter, revision: string): void {
  if (chapter.status !== 'finalized' && chapter.status !== 'archived') return
  const journal = new MemorySourceJournal(db, chapter.projectId)
  if (chapter.status === 'finalized') journal.record(MAIN_STORY_BRANCH, 'accepted', describeFileSource(chapter, revision))
  else {
    const latest = journal.latest(MAIN_STORY_BRANCH, chapter.id)
    if (latest?.kind === 'accepted') journal.record(MAIN_STORY_BRANCH, 'withdrawn', latest)
  }
}

type CurrentFile = Pick<StoredChapter, 'chapter' | 'revision'>
function acceptedByReceipt(db: Database.Database, journal: MemorySourceJournal, current: CurrentFile): boolean {
  const { chapter, revision } = current
  if (chapter.status !== 'finalized') return false
  const row = db.prepare('SELECT status, revision FROM file_draft_states WHERE project_id = ? AND chapter_id = ?')
    .get(chapter.projectId, chapter.id) as { status: string; revision: string } | undefined
  if (row) {
    if (row.status !== 'finalized') return false
    if (row.revision === revision) return true
    // 已证实正式正文保持逐字一致时，允许标题、卷归属等非正文变化重新登记来源定位。
    const previous = journal.latest(MAIN_STORY_BRANCH, chapter.id)
    return previous?.kind === 'accepted' && previous.contentHash === fileRevision(chapter.content)
  }
  const migratedDraftId = chapter.metadata?.legacyDraftId
  if (typeof migratedDraftId !== 'number' || !Number.isSafeInteger(migratedDraftId) || migratedDraftId < 1) return false
  // 迁移前已定稿的当前文件须与冻结库的同章正文匹配，不能只凭文件中自称 finalized 的字段采纳。
  const legacy = db.prepare(`SELECT c.body FROM drafts d JOIN contents c ON c.id = d.content_id
    WHERE d.id = ? AND d.chapter_number = ? AND d.branch_id IS NULL AND d.status = 'finalized'`)
    .get(migratedDraftId, chapter.number) as { body: string } | undefined
  return legacy?.body === chapter.content
}

export function createFileMemorySource(session: FileSourceSession): MemorySourceReader {
  const { projectId, projectPath, token, repo } = session
  function withJournal<T>(run: (journal: MemorySourceJournal, db: Database.Database) => T): T {
    session.assertCurrent()
    return session.withDb(db => run(new MemorySourceJournal(db, projectId), db))
  }

  async function readCurrent(change: MemorySourceChange, allowWithdrawal = false): Promise<string | null> {
    if (change.projectId !== projectId || change.storyBranchId !== MAIN_STORY_BRANCH || (change.kind === 'withdrawn' && !allowWithdrawal)) return null
    await session.assertCandidate()
    session.assertCurrent()
    const current = await repo.readCurrentChapterAt(change.storySeq)
    await session.assertCandidate()
    return withJournal((journal, db) => {
      if (!journal.isLatest(change)) return null
      if (change.kind === 'withdrawn') {
        return current?.chapter.id === change.sourceId && acceptedByReceipt(db, journal, current) ? null : ''
      }
      if (!current || !matchesMemorySourceRevision(change, current.revision) || current.chapter.id !== change.sourceId
        || fileRevision(current.chapter.content) !== change.contentHash || !acceptedByReceipt(db, journal, current)) return null
      return current.chapter.content
    })
  }

  return {
    projectPath,
    scope() {
      const sourceWatermark = withJournal(journal => journal.watermark(MAIN_STORY_BRANCH))
      return { projectId, storyBranchId: MAIN_STORY_BRANCH, sourceWatermark, connectionToken: token }
    },
    async listChanges(after, limit) {
      await session.assertCandidate()
      return withJournal(journal => journal.list(MAIN_STORY_BRANCH, after, limit))
    },
    volumeRanges() {
      return withJournal((_journal, db) => db.prepare(`SELECT volume_number AS number, chapter_start AS start, chapter_end AS end
        FROM volumes WHERE chapter_end>0 ORDER BY volume_number`).all() as { number: number; start: number; end: number }[])
    },
    characterIdentities() { return withJournal((_journal, db) => readMemoryCharacterIdentities(db)) },
    async publicationTitle(number) {
      await session.assertCandidate()
      session.assertCurrent()
      return (await repo.readCurrentChapterAt(number))?.chapter.title
    },
    readCurrent: change => readCurrent(change),
    async commitIfCurrent(change, commit) {
      return repo.withCommitLock(async () => {
        const body = await readCurrent(change, true)
        session.assertCurrent()
        return body === null ? null : commit(body)
      })
    },
    async reconcile(after = 0, limit = 32) {
      validateReconcileRange(after, limit)
      await session.assertCandidate()
      session.assertCurrent()
      const indexed = (await repo.list()).filter(item => item.number > after && item.status === 'finalized')
        .sort((a, b) => a.number - b.number).slice(0, limit).map(item => item.number)
      const known = withJournal(journal => journal.trackedStorySequences(MAIN_STORY_BRANCH, after, limit))
      const page = [...new Set([...indexed, ...known])].sort((a, b) => a - b).slice(0, limit)
      // 扫描不占章写锁。作者写入期间等回执结清，再核对扫描水位与被采纳的 revision。
      for (let attempt = 0; attempt < 5; attempt++) {
        const before = withJournal(journal => journal.watermark(MAIN_STORY_BRANCH))
        const chapters: Array<CurrentFile | null> = []
        for (const number of page) chapters.push(await repo.readCurrentChapterAt(number))
        await session.assertCandidate()
        if (await repo.isCommitLocked()) { await setTimeout(20 * (attempt + 1)); continue }
        const applied = withJournal((journal, db) => db.transaction(() => {
          if (before !== journal.watermark(MAIN_STORY_BRANCH)) return false
          page.forEach((number, index) => {
            const chapter = chapters[index]
            const available = chapter && acceptedByReceipt(db, journal, chapter)
            for (const prior of journal.acceptedAt(MAIN_STORY_BRANCH, number)) {
              if (!available || prior.sourceId !== chapter.chapter.id) journal.record(MAIN_STORY_BRANCH, 'withdrawn', prior)
            }
            if (available) journal.record(MAIN_STORY_BRANCH, 'accepted', describeFileSource(chapter.chapter, chapter.revision))
          })
          return true
        }).immediate())
        if (applied) return { next: page.length === limit ? page.at(-1)! : null }
        await setTimeout(20 * (attempt + 1))
      }
      throw new Error('File manuscript changed during source reconciliation')
    },
  }
}

/** 文件画册仅通过已激活项目的读取端口解析章号，项目切换后废弃旧结果。 */
export async function artworkChapter(senderId: number, token: string, number: number) {
  const session = sessions.get(senderId)
  if (!session || !token || session.token !== token) throw new Error('invalid')
  await session.assertCandidate()
  const stored = await session.repo.readCurrentChapterAt(number)
  session.assertCurrent()
  if (sessions.get(senderId) !== session || stored?.chapter.projectId !== session.projectId) throw new Error('invalid')
  return stored.chapter
}
