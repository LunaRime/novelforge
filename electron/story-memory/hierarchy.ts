import type { DatabaseSync } from 'node:sqlite'
import { hasIdentity, isEventSequence, planStoryMemoryHierarchy, type StoryMemoryChapter, type StoryMemoryHierarchyFact, type StoryMemorySummary, type StoryMemoryVolume } from '../../src/core'

export const HIERARCHY_SCHEMA_V1 = `
  CREATE TABLE memory_hierarchy_generations (
    branch_id TEXT PRIMARY KEY NOT NULL, generation INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE memory_hierarchy_projections (
    branch_id TEXT NOT NULL, summary_key TEXT NOT NULL, summary_kind TEXT NOT NULL CHECK(summary_kind IN ('arc','volume','book')),
    source_watermark INTEGER NOT NULL, fact_generation INTEGER NOT NULL,
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)), PRIMARY KEY(branch_id, summary_key)
  ) STRICT;
  CREATE TRIGGER memory_hierarchy_fact_added AFTER INSERT ON memory_versions WHEN NEW.status='active' BEGIN
    INSERT INTO memory_hierarchy_generations VALUES (NEW.branch_id, 1)
      ON CONFLICT(branch_id) DO UPDATE SET generation=generation+1;
  END;
  CREATE TRIGGER memory_hierarchy_fact_changed AFTER UPDATE OF status,value_text ON memory_versions
    WHEN NEW.status='active' OR OLD.status='active' BEGIN
    INSERT INTO memory_hierarchy_generations VALUES (NEW.branch_id, 1)
      ON CONFLICT(branch_id) DO UPDATE SET generation=generation+1;
  END;
  CREATE TRIGGER memory_hierarchy_fact_removed AFTER DELETE ON memory_versions WHEN OLD.status='active' BEGIN
    INSERT INTO memory_hierarchy_generations VALUES (OLD.branch_id, 1)
      ON CONFLICT(branch_id) DO UPDATE SET generation=generation+1;
  END;
`

type RefRow = { source_id: string; revision_id: string; source_seq: number; content_hash: string; story_seq: number }
type FactRow = RefRow & {
  memory_id: string; version_id: string; value_text: string; kind: string; pinned: number; authority: string;
  story_from_seq: number; story_to_seq: number | null; revealed_at_seq: number | null
}

export interface MemoryHierarchyListEntry {
  key: string
  kind: StoryMemorySummary['kind']
  sourceWatermark: number
}

/** 使用正式来源和有效事实构建可重算摘要。旧水位或事实代号的投影不可读。 */
export class MemoryHierarchy {
  constructor(private readonly db: DatabaseSync, private readonly projectId: string) {}

  refresh(branch: string, sourceWatermark: number, volumes: readonly StoryMemoryVolume[]): 'saved' | 'stale' {
    if (!hasIdentity(branch) || !isEventSequence(sourceWatermark)) return 'stale'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.refreshLocked(branch, sourceWatermark, volumes)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* SQLite 可能已经回滚。 */ }
      throw error
    }
  }

  private refreshLocked(branch: string, sourceWatermark: number, volumes: readonly StoryMemoryVolume[]): 'saved' | 'stale' {
    const state = this.db.prepare(`SELECT
      coalesce((SELECT max(source_seq) FROM source_commit_receipts WHERE branch_id=?),0) AS watermark,
      coalesce((SELECT generation FROM memory_hierarchy_generations WHERE branch_id=?),0) AS generation`).get(branch, branch)!
    if (state.watermark !== sourceWatermark) return 'stale'

    const refs = this.db.prepare(`SELECT r.source_id,r.revision_id,r.source_seq,r.content_hash,r.story_seq FROM source_heads h
      JOIN source_revisions r ON r.branch_id=h.branch_id AND r.source_id=h.source_id AND r.revision_id=h.revision_id
      WHERE h.branch_id=? ORDER BY r.story_seq,r.source_id`).all(branch) as unknown as RefRow[]
    const mapSource = (row: RefRow) => ({ projectId: this.projectId, storyBranchId: branch, sourceId: row.source_id,
      revisionId: row.revision_id, sourceEventSeq: row.source_seq, contentHash: row.content_hash })
    const chapters: StoryMemoryChapter[] = refs.map(row => ({ ...mapSource(row), storySeq: row.story_seq, status: 'accepted' }))

    // 通用摘要不继承角色私有认知。时间和揭示水位由每个摘要的收尾章决定。
    const rows = this.db.prepare(`SELECT i.memory_id,v.version_id,v.value_text,i.kind,i.pinned,v.authority,
      r.source_id,r.revision_id,r.source_seq,r.content_hash,r.story_seq,d.story_from_seq,d.story_to_seq,d.revealed_at_seq
      FROM memory_versions v JOIN memory_items i ON i.memory_id=v.memory_id JOIN memory_validity d ON d.version_id=v.version_id
      JOIN source_heads h ON h.branch_id=v.branch_id AND h.source_id=v.source_id AND h.revision_id=v.revision_id
      JOIN source_revisions r ON r.branch_id=h.branch_id AND r.source_id=h.source_id AND r.revision_id=h.revision_id
      WHERE v.branch_id=? AND v.status='active' AND d.pov_entity_id IS NULL AND i.kind<>'experience'`).all(branch) as unknown as FactRow[]
    const facts: StoryMemoryHierarchyFact[] = rows.map(row => ({ memoryId: row.memory_id, versionId: row.version_id, source: mapSource(row),
      text: row.value_text, status: 'active', priority: row.pinned || row.kind === 'rule' ? 'constraint'
        : row.kind === 'event' || row.kind === 'foreshadow' ? 'milestone' : 'detail',
      storyFromSeq: row.story_from_seq, storyToSeq: row.story_to_seq ?? undefined, revealedAtSeq: row.revealed_at_seq ?? undefined }))
    const { arcs, volumes: completed, book } = planStoryMemoryHierarchy({ projectId: this.projectId, storyBranchId: branch, sourceWatermark }, chapters, volumes, facts)
    const store = this.db.prepare(`INSERT INTO memory_hierarchy_projections(branch_id,summary_key,summary_kind,source_watermark,fact_generation,snapshot)
      VALUES (?,?,?,?,?,?) ON CONFLICT(branch_id,summary_key) DO UPDATE SET summary_kind=excluded.summary_kind,
      source_watermark=excluded.source_watermark,fact_generation=excluded.fact_generation,snapshot=excluded.snapshot`)
    const keep = new Set<string>()
    for (const summary of [...arcs, ...completed, book]) {
      store.run(branch, summary.key, summary.kind, sourceWatermark, state.generation, JSON.stringify(summary))
      keep.add(summary.key)
    }
    const remove = this.db.prepare('DELETE FROM memory_hierarchy_projections WHERE branch_id=? AND summary_key=?')
    for (const row of this.db.prepare('SELECT summary_key FROM memory_hierarchy_projections WHERE branch_id=?').all(branch)) {
      if (!keep.has(String(row.summary_key))) remove.run(branch, row.summary_key)
    }
    return 'saved'
  }

  read(branch: string, key: string): StoryMemorySummary | null {
    const row = this.db.prepare(`SELECT snapshot FROM memory_hierarchy_projections p WHERE p.branch_id=? AND p.summary_key=?
      AND p.source_watermark=coalesce((SELECT max(source_seq) FROM source_commit_receipts WHERE branch_id=p.branch_id),0)
      AND p.fact_generation=coalesce((SELECT generation FROM memory_hierarchy_generations WHERE branch_id=p.branch_id),0)`)
      .get(branch, key)
    return row ? JSON.parse(String(row.snapshot)) as StoryMemorySummary : null
  }

  list(branch: string, afterKey = '', limit = 50): MemoryHierarchyListEntry[] {
    if (!isEventSequence(limit)) return []
    return this.db.prepare(`SELECT summary_key AS key,summary_kind AS kind,source_watermark AS sourceWatermark
      FROM memory_hierarchy_projections p WHERE p.branch_id=? AND p.summary_key>?
      AND p.source_watermark=coalesce((SELECT max(source_seq) FROM source_commit_receipts WHERE branch_id=p.branch_id),0)
      AND p.fact_generation=coalesce((SELECT generation FROM memory_hierarchy_generations WHERE branch_id=p.branch_id),0)
      ORDER BY p.summary_key LIMIT ?`).all(branch, afterKey, Math.min(limit, 200)) as unknown as MemoryHierarchyListEntry[]
  }

  /** 每一层各自保留最近的快照，大作品的剧情弧不会挤掉卷和全书。 */
  recent(branch: string, perKind: number): StoryMemorySummary[] {
    return this.db.prepare(`SELECT snapshot FROM (
      SELECT snapshot, summary_kind, row_number() OVER (
        PARTITION BY summary_kind ORDER BY CAST(substr(summary_key,
          CASE WHEN summary_kind='arc' THEN instr(summary_key,':') ELSE instr(summary_key,'-') END + 1
        ) AS INTEGER) DESC, summary_key DESC
      ) AS position FROM memory_hierarchy_projections p WHERE p.branch_id=?
      AND p.source_watermark=coalesce((SELECT max(source_seq) FROM source_commit_receipts WHERE branch_id=p.branch_id),0)
      AND p.fact_generation=coalesce((SELECT generation FROM memory_hierarchy_generations WHERE branch_id=p.branch_id),0)
    ) WHERE position<=? ORDER BY summary_kind,position`).all(branch, perKind)
      .map(row => JSON.parse(String(row.snapshot)) as StoryMemorySummary)
  }

  invalidate(branch: string): void {
    this.db.prepare('DELETE FROM memory_hierarchy_projections WHERE branch_id=?').run(branch)
  }
}
