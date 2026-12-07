import { randomUUID } from 'node:crypto'
import type { ChapterIndexDatabase, CommittedStorySourceChange } from '../../src/core'
import { logger } from '../utils/logger'

export type MemorySourceChange = CommittedStorySourceChange & {
  storySeq: number
  committedAtMs: number
  volumeId?: string
}

export type MemorySourceDescriptor = Pick<MemorySourceChange, 'sourceId' | 'revisionId' | 'contentHash' | 'storySeq' | 'volumeId'>

export function memorySourceRevision(editorRevision: string, sourceEventSeq: number): string {
  return `${editorRevision}:${sourceEventSeq}`
}

/** 同一原文可在撤回后再次定稿。回执序号区分两次授权，原始 revision 仍能复核。 */
export function matchesMemorySourceRevision(change: MemorySourceChange, editorRevision: string): boolean {
  return change.revisionId === memorySourceRevision(editorRevision, change.sourceEventSeq)
}

type SourceRow = {
  source_event_seq: number
  story_branch_id: string
  source_id: string
  revision_id: string
  content_hash: string
  story_seq: number
  volume_id: string | null
  committed_at_ms: number
  kind: MemorySourceChange['kind']
}

/** 来源提交优先。附属回执失败时回滚附属写入，由下次对账补齐。 */
export function withMemorySourceOutbox(db: ChapterIndexDatabase, run: () => void): void {
  try {
    db.exec('SAVEPOINT memory_source_write')
    try {
      run()
      db.exec('RELEASE memory_source_write')
    } catch (error) {
      db.exec('ROLLBACK TO memory_source_write')
      db.exec('RELEASE memory_source_write')
      throw error
    }
  } catch {
    logger.warn('MemorySource', '来源回执暂未登记，等待下次对账')
  }
}

/** 来源库自有事实回执，只登记定位和散列，正文仍由原存储拥有。 */
export class MemorySourceJournal {
  private readonly selectLatest
  private readonly insert

  constructor(private readonly db: ChapterIndexDatabase, private readonly projectId: string) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_story_source_outbox (
        source_event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        story_branch_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        story_seq INTEGER NOT NULL CHECK(story_seq > 0),
        volume_id TEXT,
        committed_at_ms INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('accepted', 'withdrawn'))
      );
      CREATE INDEX IF NOT EXISTS idx_mem_story_source_queue
        ON memory_story_source_outbox(project_id, story_branch_id, source_event_seq);
      CREATE INDEX IF NOT EXISTS idx_mem_story_source_latest
        ON memory_story_source_outbox(project_id, story_branch_id, source_id, source_event_seq DESC);
      CREATE INDEX IF NOT EXISTS idx_mem_story_source_position
        ON memory_story_source_outbox(project_id, story_branch_id, story_seq, source_event_seq);
      CREATE TABLE IF NOT EXISTS memory_story_chapter_identity (
        project_id TEXT NOT NULL,
        chapter_number INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        PRIMARY KEY(project_id, chapter_number),
        UNIQUE(project_id, source_id)
      );
    `)
    this.selectLatest = db.prepare(`SELECT * FROM memory_story_source_outbox
      WHERE project_id = ? AND story_branch_id = ? AND source_id = ? ORDER BY source_event_seq DESC LIMIT 1`)
    this.insert = db.prepare(`INSERT INTO memory_story_source_outbox
      (project_id, story_branch_id, source_id, revision_id, content_hash, story_seq, volume_id, committed_at_ms, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
  }

  private toChange(row: SourceRow): MemorySourceChange {
    return {
      projectId: this.projectId, storyBranchId: row.story_branch_id, sourceEventSeq: row.source_event_seq,
      eventId: `story-source-${row.source_event_seq}`, sourceId: row.source_id, revisionId: memorySourceRevision(row.revision_id, row.source_event_seq),
      contentHash: row.content_hash, storySeq: row.story_seq, volumeId: row.volume_id ?? undefined,
      kind: row.kind, committedAtMs: row.committed_at_ms,
    }
  }

  latest(branch: string, sourceId: string): MemorySourceChange | undefined {
    const [row] = this.selectLatest.all(this.projectId, branch, sourceId) as SourceRow[]
    return row && this.toChange(row)
  }

  watermark(branch: string): number {
    const [row] = this.db.prepare(`SELECT source_event_seq AS seq FROM memory_story_source_outbox
      WHERE project_id = ? AND story_branch_id = ? ORDER BY source_event_seq DESC LIMIT 1`)
      .all(this.projectId, branch) as Array<{ seq: number }>
    return row?.seq ?? 0
  }

  list(branch: string, after: number, limit: number): MemorySourceChange[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error('Invalid story source queue range')
    }
    return (this.db.prepare(`SELECT * FROM memory_story_source_outbox
      WHERE project_id = ? AND story_branch_id = ? AND source_event_seq > ? ORDER BY source_event_seq LIMIT ?`)
      .all(this.projectId, branch, after, limit) as SourceRow[]).map(row => this.toChange(row))
  }

  /** 调用方持有来源事务。只对当前状态的实际变化推进水位，重复回放返回原回执。 */
  record(branch: string, kind: MemorySourceChange['kind'], source: MemorySourceDescriptor, at = Date.now()): MemorySourceChange {
    const [latest] = this.selectLatest.all(this.projectId, branch, source.sourceId) as SourceRow[]
    const revision = kind === 'withdrawn' && latest ? latest.revision_id : source.revisionId
    if (latest && latest.kind === kind && latest.revision_id === revision && latest.content_hash === source.contentHash
      && latest.story_seq === source.storySeq && (latest.volume_id ?? undefined) === source.volumeId) return this.toChange(latest)
    const [row] = this.insert.all(this.projectId, branch, source.sourceId, revision, source.contentHash,
      source.storySeq, source.volumeId ?? null, at, kind) as SourceRow[]
    return this.toChange(row)
  }

  /** 主线只有章号定位。首次登记后使用持久 UUID，后续版本和标题共用同一身份。 */
  sqliteChapterId(chapterNumber: number): string {
    this.db.prepare(`INSERT OR IGNORE INTO memory_story_chapter_identity(project_id, chapter_number, source_id)
      VALUES (?, ?, ?)`)
      .run(this.projectId, chapterNumber, randomUUID())
    const [row] = this.db.prepare(`SELECT source_id AS id FROM memory_story_chapter_identity
      WHERE project_id = ? AND chapter_number = ?`).all(this.projectId, chapterNumber) as Array<{ id: string }>
    return row.id
  }

  sqliteChapterIdIfKnown(chapterNumber: number): string | undefined {
    const [row] = this.db.prepare(`SELECT source_id AS id FROM memory_story_chapter_identity
      WHERE project_id = ? AND chapter_number = ?`).all(this.projectId, chapterNumber) as Array<{ id: string }>
    return row?.id
  }

  acceptedAt(branch: string, storySeq: number): MemorySourceChange[] {
    return (this.db.prepare(`SELECT e.* FROM memory_story_source_outbox e
      WHERE e.project_id = ? AND e.story_branch_id = ? AND e.story_seq = ? AND e.kind = 'accepted'
        AND e.source_event_seq = (SELECT MAX(h.source_event_seq) FROM memory_story_source_outbox h
          WHERE h.project_id = e.project_id AND h.story_branch_id = e.story_branch_id AND h.source_id = e.source_id)`)
      .all(this.projectId, branch, storySeq) as SourceRow[]).map(row => this.toChange(row))
  }

  trackedStorySequences(branch: string, after: number, limit: number): number[] {
    return (this.db.prepare(`SELECT DISTINCT story_seq AS seq FROM memory_story_source_outbox
      WHERE project_id = ? AND story_branch_id = ? AND story_seq > ? ORDER BY story_seq LIMIT ?`)
      .all(this.projectId, branch, after, limit) as Array<{ seq: number }>).map(row => row.seq)
  }

  isLatest(change: MemorySourceChange): boolean {
    const head = this.latest(change.storyBranchId, change.sourceId)
    return change.projectId === this.projectId && !!head && head.sourceEventSeq === change.sourceEventSeq
      && head.revisionId === change.revisionId && head.contentHash === change.contentHash && head.kind === change.kind
  }
}
