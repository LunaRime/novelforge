import type Database from 'better-sqlite3'
import { fileRevision } from '../../src/core'
import { capturePilotProject, isCurrentPilotProject, pilotProjectIdentity } from '../agent-context/pilot-project'
import { captureProjectWriteScope } from './project-write-scope'
import { storyMemoryExists } from '../story-memory/project'
import { retrievalTrackingExists } from '../retrieval/project'
import { MemorySourceJournal, matchesMemorySourceRevision, withMemorySourceOutbox, type MemorySourceChange, type MemorySourceDescriptor } from './memory-source-journal'
import { MAIN_STORY_BRANCH, readMemoryCharacterIdentities, validateReconcileRange, type MemorySourceReader } from './memory-source-reader'

type AcceptedDraft = { id: number; content: string; title: string | null; volume_number: number | null }

function readAcceptedDraft(db: Database.Database, chapter: number): AcceptedDraft | undefined {
  // 章内草稿分支合并只生成一份工作稿。此处仅采纳主线最后一个正式版本。
  return db.prepare(`SELECT d.id, c.body AS content, b.title, b.volume_number FROM drafts d
    JOIN contents c ON c.id = d.content_id LEFT JOIN blueprints b ON b.chapter_number = d.chapter_number
    WHERE d.chapter_number = ? AND d.branch_id IS NULL AND d.status = 'finalized'
    ORDER BY d.version DESC, d.id DESC LIMIT 1`).get(chapter) as AcceptedDraft | undefined
}

function describeSqliteSource(sourceId: string, chapter: number, draft: AcceptedDraft): MemorySourceDescriptor {
  const contentHash = fileRevision(draft.content)
  return { sourceId, revisionId: fileRevision(JSON.stringify([draft.id, contentHash, draft.title, draft.volume_number, chapter])),
    contentHash, storySeq: chapter, volumeId: draft.volume_number == null ? undefined : `volume-${draft.volume_number}` }
}

function appendSqliteChapter(db: Database.Database, journal: MemorySourceJournal, chapter: number): void {
  const accepted = readAcceptedDraft(db, chapter)
  if (accepted) {
    const sourceId = journal.sqliteChapterId(chapter)
    journal.record(MAIN_STORY_BRANCH, 'accepted', describeSqliteSource(sourceId, chapter, accepted))
    return
  }
  const sourceId = journal.sqliteChapterIdIfKnown(chapter)
  const previous = sourceId ? journal.latest(MAIN_STORY_BRANCH, sourceId) : undefined
  if (previous?.kind === 'accepted') journal.record(MAIN_STORY_BRANCH, 'withdrawn', previous)
}

/** 由受信任的普通项目正式稿事务调用，其他来源写入由重开对账补齐。 */
export function mirrorCurrentSqliteMemoryChapter(chapter: number): void {
  const project = capturePilotProject()
  if (!project.root || !project.db?.open || project.db.memory
    || (!storyMemoryExists(project.root) && !retrievalTrackingExists(project.root))) return
  const { db } = project
  withMemorySourceOutbox(db, () => {
    const projectId = pilotProjectIdentity(project)
    if (projectId) appendSqliteChapter(db, new MemorySourceJournal(db, projectId), chapter)
  })
}

/** 保留同路径重开的连接隔离，队列只读取当前已打开且已核验的作品。 */
export function captureSqliteMemorySource(create = false): MemorySourceReader | null {
  const project = capturePilotProject()
  if (!project.root || !project.db?.open || project.db.memory) return null
  if (!create && !storyMemoryExists(project.root) && !retrievalTrackingExists(project.root)) return null
  const projectId = pilotProjectIdentity(project, create ? project.root : undefined)
  if (!projectId) return null
  const { root: projectPath, db } = project
  const connection = captureProjectWriteScope()
  const journal = new MemorySourceJournal(db, projectId)

  function requireCurrent() {
    if (!db.open || !isCurrentPilotProject(project) || captureProjectWriteScope().token !== connection.token) {
      throw new Error('SQLite memory source connection changed')
    }
  }

  function readCurrent(change: MemorySourceChange, allowWithdrawal = false): string | null {
    requireCurrent()
    if (change.storyBranchId !== MAIN_STORY_BRANCH || !journal.isLatest(change)
      || journal.sqliteChapterIdIfKnown(change.storySeq) !== change.sourceId) return null
    const current = readAcceptedDraft(db, change.storySeq)
    if (change.kind === 'withdrawn') return allowWithdrawal && !current ? '' : null
    if (!current || !matchesMemorySourceRevision(change, describeSqliteSource(change.sourceId, change.storySeq, current).revisionId)) return null
    return current.content
  }

  return {
    projectPath,
    scope() {
      requireCurrent()
      return { projectId, storyBranchId: MAIN_STORY_BRANCH, sourceWatermark: journal.watermark(MAIN_STORY_BRANCH), connectionToken: connection.token }
    },
    async listChanges(after, limit) {
      requireCurrent()
      return journal.list(MAIN_STORY_BRANCH, after, limit)
    },
    volumeRanges() {
      requireCurrent()
      return db.prepare(`SELECT volume_number AS number, chapter_start AS start, chapter_end AS end FROM volumes
        WHERE chapter_end>0 ORDER BY volume_number`).all() as { number: number; start: number; end: number }[]
    },
    characterIdentities() { requireCurrent(); return readMemoryCharacterIdentities(db) },
    async publicationTitle(number) { return readAcceptedDraft(db, number)?.title },
    async readCurrent(change) { return readCurrent(change) },
    async commitIfCurrent(change, commit) {
      return db.transaction(() => {
        const body = readCurrent(change, true)
        return body === null ? null : commit(body)
      }).immediate()
    },
    async reconcile(after = 0, limit = 32) {
      requireCurrent()
      validateReconcileRange(after, limit)
      const page = db.prepare(`SELECT chapter_number AS number FROM (
        SELECT chapter_number FROM drafts WHERE chapter_number > ? AND branch_id IS NULL AND status = 'finalized'
        UNION
        SELECT chapter_number FROM memory_story_chapter_identity WHERE project_id = ? AND chapter_number > ?
      ) ORDER BY number LIMIT ?`).all(after, projectId, after, limit) as Array<{ number: number }>
      db.transaction(() => {
        for (const { number } of page) appendSqliteChapter(db, journal, number)
      }).immediate()
      return { next: page.length === limit ? page.at(-1)!.number : null }
    },
  }
}
