import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hasIdentity, isEventSequence, type StoryMemoryFact, type StoryMemoryFactView, type StoryMemoryQuery, type StoryMemorySourceChange, type StoryMemoryVolume } from '../../src/core'
import { migrateStoryMemory, storyMemoryTransaction } from './schema'
import { MemoryWorksets } from './worksets'
import { MemoryHierarchy } from './hierarchy'
import { ExperienceStore } from './experience-store'

const EXTRACTOR_VERSION = 'facts-v1'
const LEASE_MS = 60_000
const RETRY_DELAYS = [5_000, 30_000, 120_000]
const kinds = new Set(['event', 'state', 'relationship', 'item_ownership', 'rule', 'foreshadow', 'knowledge', 'summary', 'experience'])
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

export interface StoryMemoryClaim {
  id: string
  leaseToken: string
  source: StoryMemorySourceChange
  attempts: number
}

interface JobRow {
  job_id: string; lease_token: string | null; lease_until_ms: number | null; status: string; attempts: number; payload: string
}
interface FactRow {
  memory_id: string; version_id: string; kind: StoryMemoryFact['kind']; fact_key: string; value_text: string
  entity_id: string | null; status: StoryMemoryFactView['status']; authority: StoryMemoryFactView['authority']
  branch_id: string; source_id: string; revision_id: string; source_seq: number; content_hash: string
  quote: string; start_offset: number; end_offset: number; story_from_seq: number
  story_to_seq: number | null; revealed_at_seq: number | null; pov_entity_id: string | null
}

const SELECT_FACT = `SELECT i.memory_id,i.kind,i.fact_key,i.entity_id,v.version_id,v.value_text,v.status,v.authority,
  s.branch_id,s.source_id,s.revision_id,s.source_seq,s.content_hash,e.quote,e.start_offset,e.end_offset,
  d.story_from_seq,d.story_to_seq,d.revealed_at_seq,d.pov_entity_id
  FROM memory_versions v JOIN memory_items i ON i.memory_id=v.memory_id
  JOIN source_revisions s ON s.branch_id=v.branch_id AND s.source_id=v.source_id AND s.revision_id=v.revision_id
  JOIN memory_evidence e ON e.version_id=v.version_id JOIN memory_validity d ON d.version_id=v.version_id`

function evidenceMatches(fact: StoryMemoryFact, text: string): boolean {
  const evidence = fact?.evidence
  return Boolean(evidence && hasIdentity(evidence.quote) && evidence.quote.length <= 640
    && isEventSequence(evidence.startOffset) && isEventSequence(evidence.endOffset)
    && evidence.endOffset === evidence.startOffset + evidence.quote.length
    && text.slice(evidence.startOffset, evidence.endOffset) === evidence.quote)
}

function validFact(fact: StoryMemoryFact, text: string, source: StoryMemorySourceChange): boolean {
  return evidenceMatches(fact, text) && kinds.has(fact.kind) && hasIdentity(fact.key) && fact.key.length <= 320
    && hasIdentity(fact.value) && fact.value.length <= 2000 && isEventSequence(fact.storyFromSeq)
    && fact.storyFromSeq <= source.storySeq
    && (fact.storyToSeq === undefined || (isEventSequence(fact.storyToSeq) && fact.storyToSeq > fact.storyFromSeq))
    && (fact.revealedAtSeq === undefined || (isEventSequence(fact.revealedAtSeq) && fact.revealedAtSeq >= fact.storyFromSeq))
    && (fact.entityId === undefined || hasIdentity(fact.entityId)) && (fact.povEntityId === undefined || hasIdentity(fact.povEntityId))
    && (fact.dependencies === undefined || (Array.isArray(fact.dependencies) && fact.dependencies.length <= 32 && fact.dependencies.every(hasIdentity)))
}

function payloadFor(change: StoryMemorySourceChange): string {
  const { projectId, storyBranchId, sourceId, revisionId, sourceEventSeq, contentHash, eventId, kind, storySeq, committedAtMs, volumeId } = change
  return JSON.stringify({ projectId, storyBranchId, sourceId, revisionId, sourceEventSeq, contentHash, eventId, kind, storySeq, committedAtMs, volumeId })
}

export function openStoryMemory(directory: string, projectId: string): StoryMemoryRepository {
  if (!hasIdentity(projectId)) throw new Error('Invalid story memory project')
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, 'memory.db'))
  try {
    migrateStoryMemory(db, projectId)
    return new StoryMemoryRepository(db, projectId)
  } catch (error) {
    db.close()
    throw error
  }
}

/** 每个作品独立保存提交源、证据和任务。只从已提交的来源回执构造正式任务。 */
export class StoryMemoryRepository {
  constructor(private readonly db: DatabaseSync, readonly projectId: string) {}

  close(): void { this.db.close() }

  isEnabled(): boolean {
    return this.db.prepare('SELECT enabled FROM memory_meta').get()?.enabled === 1
  }

  enable(): void { this.db.prepare('UPDATE memory_meta SET enabled=1').run() }

  worksets(): MemoryWorksets { return new MemoryWorksets(this.db, this.projectId) }

  hierarchy(): MemoryHierarchy { return new MemoryHierarchy(this.db, this.projectId) }

  experience(): ExperienceStore { return new ExperienceStore(this.db, 'project') }

  closedVolumes(branch: string, ranges: readonly { number: number; start: number; end: number }[]): StoryMemoryVolume[] {
    const members = this.db.prepare(`SELECT r.source_id,r.story_seq FROM source_revisions r JOIN source_heads h ON h.branch_id=r.branch_id
      AND h.source_id=r.source_id AND h.revision_id=r.revision_id WHERE r.branch_id=? AND r.story_seq>=? AND r.story_seq<=?
      ORDER BY r.story_seq,r.source_id`)
    return ranges.flatMap(({ number, start, end }) => {
      if (![number, start, end].every(isEventSequence) || start < 1 || end < start) return []
      const rows = members.all(branch, start, end)
      if (rows.length !== end - start + 1 || !rows.every((row, index) => row.story_seq === start + index)) return []
      return [{ id: `volume-${number}`, completed: true, chapterIds: rows.map(row => String(row.source_id)) }]
    })
  }

  sourceEvent(branch: string, seq: number): StoryMemorySourceChange | null {
    const row = this.db.prepare('SELECT payload FROM source_commit_receipts WHERE branch_id=? AND source_seq=?').get(branch, seq)
    return row ? JSON.parse(String(row.payload)) : null
  }

  scanCursor(): number { return Number(this.db.prepare('SELECT scan_cursor FROM memory_meta').get()?.scan_cursor ?? 0) }

  saveScanCursor(previous: number, next: number | null): void {
    this.db.prepare('UPDATE memory_meta SET scan_cursor=? WHERE coalesce(scan_cursor,0)=?').run(next, previous)
  }

  /** 旧文档仅作为不可自动激活的候选，保留原文及内容指纹。 */
  importLegacy(files: readonly { name: string; content: string }[], atMs: number): number {
    return storyMemoryTransaction(this.db, () => {
      const add = this.db.prepare(`INSERT INTO memory_legacy_candidates(candidate_id,name,content_hash,content,imported_at_ms)
        VALUES (?,?,?,?,?) ON CONFLICT(name,content_hash) DO NOTHING`)
      let count = 0
      for (const { name, content } of files) count += Number(add.run(randomUUID(), name, sha(content), content, atMs).changes)
      return count
    })
  }

  listLegacy(limit: number) {
    return this.db.prepare(`SELECT candidate_id AS id,name,content,imported_at_ms AS importedAtMs FROM memory_legacy_candidates
      ORDER BY imported_at_ms DESC,candidate_id DESC LIMIT ?`).all(Math.min(100, Math.max(0, limit)))
  }

  listLegacyNames(limit: number): { id: string; name: string }[] {
    return this.db.prepare(`SELECT candidate_id AS id,name FROM memory_legacy_candidates
      ORDER BY imported_at_ms DESC,candidate_id DESC LIMIT ?`).all(limit) as { id: string; name: string }[]
  }

  watermark(branch: string): number {
    return Number(this.db.prepare('SELECT max(source_seq) AS seq FROM source_commit_receipts WHERE branch_id=?').get(branch)?.seq ?? 0)
  }

  /** 同一来源的撤回和所有依赖的撤回一起发生，读取不会看到部分更新。 */
  recordSource(change: StoryMemorySourceChange): { status: 'queued' | 'already-queued'; jobId: string | null } | { status: 'conflict' } {
    const { storyBranchId: branch, sourceId, revisionId, sourceEventSeq: seq, eventId, contentHash, storySeq, kind, committedAtMs } = change
    if (change.projectId !== this.projectId || ![branch, sourceId, revisionId, eventId].every(hasIdentity)
      || !/^[0-9a-f]{64}$/u.test(contentHash) || !['accepted', 'withdrawn'].includes(kind)
      || ![seq, storySeq, committedAtMs].every(isEventSequence) || seq === 0) return { status: 'conflict' }
    return storyMemoryTransaction(this.db, () => {
      const payload = payloadFor(change)
      const old = this.db.prepare('SELECT payload,job_id FROM source_commit_receipts WHERE branch_id=? AND event_id=?').get(branch, eventId)
      if (old) return old.payload === payload ? { status: 'already-queued', jobId: old.job_id as string | null } : { status: 'conflict' }
      if (seq <= this.watermark(branch)) return { status: 'conflict' }
      const revision = this.db.prepare(`SELECT source_seq FROM source_revisions WHERE branch_id=? AND source_id=? AND revision_id=?`)
        .get(branch, sourceId, revisionId)
      if (revision && kind === 'accepted') return { status: 'conflict' }

      this.invalidateSource(branch, sourceId)
      const jobId = kind === 'accepted' ? randomUUID() : null
      if (jobId) {
        this.db.prepare(`INSERT INTO source_revisions(branch_id,source_id,revision_id,source_seq,story_seq,content_hash,committed_at_ms,volume_id)
          VALUES (?,?,?,?,?,?,?,?)`).run(branch, sourceId, revisionId, seq, storySeq, contentHash, committedAtMs, change.volumeId ?? null)
        this.db.prepare(`INSERT INTO memory_jobs(job_id,branch_id,source_id,revision_id,extractor_version,status,next_run_at_ms)
          VALUES (?,?,?,?,?,'pending',?)`).run(jobId, branch, sourceId, revisionId, EXTRACTOR_VERSION, committedAtMs)
      }
      this.db.prepare(`INSERT INTO source_heads(branch_id,source_id,revision_id,source_seq) VALUES (?,?,?,?)
        ON CONFLICT(branch_id,source_id) DO UPDATE SET revision_id=excluded.revision_id,source_seq=excluded.source_seq`)
        .run(branch, sourceId, jobId ? revisionId : null, seq)
      this.db.prepare('INSERT INTO source_commit_receipts VALUES (?,?,?,?,?)').run(branch, eventId, seq, payload, jobId)
      return { status: 'queued', jobId }
    })
  }

  private invalidateSource(branch: string, sourceId: string): void {
    this.db.prepare(`WITH RECURSIVE affected(id) AS (
      SELECT version_id FROM memory_versions WHERE branch_id=? AND source_id=?
      UNION SELECT d.child_version_id FROM memory_dependencies d JOIN affected a ON a.id=d.parent_version_id
    ) UPDATE memory_versions SET status='stale' WHERE version_id IN (SELECT id FROM affected)
      AND status IN ('active','candidate','disputed')`).run(branch, sourceId)
    this.db.prepare(`UPDATE memory_jobs SET status='obsolete',lease_token=NULL,lease_until_ms=NULL
      WHERE branch_id=? AND source_id=? AND status IN ('pending','running','failed')`).run(branch, sourceId)
  }

  claim(branch: string, atMs: number, storySeq?: number): StoryMemoryClaim | null {
    return storyMemoryTransaction(this.db, () => {
      const running = this.db.prepare(`SELECT 1 FROM memory_jobs WHERE status='running' AND lease_until_ms>? LIMIT 1`).get(atMs)
      if (running) return null
      this.db.prepare(`UPDATE memory_jobs SET status='failed',error_code='lease_expired',lease_token=NULL,lease_until_ms=NULL
        WHERE branch_id=? AND status='running' AND lease_until_ms<=? AND attempts>=?`).run(branch, atMs, RETRY_DELAYS.length + 1)
      const row = this.db.prepare(`SELECT j.job_id,j.attempts,c.payload FROM memory_jobs j JOIN source_commit_receipts c ON c.job_id=j.job_id
        JOIN source_revisions s ON s.branch_id=j.branch_id AND s.source_id=j.source_id AND s.revision_id=j.revision_id
        WHERE j.branch_id=? AND ((j.status='pending' AND j.next_run_at_ms<=?) OR (j.status='running' AND j.lease_until_ms<=?))
          AND (? IS NULL OR s.story_seq=?) ORDER BY j.next_run_at_ms,c.source_seq LIMIT 1`)
        .get(branch, atMs, atMs, storySeq ?? null, storySeq ?? null)
      if (!row) return null
      const leaseToken = randomUUID()
      this.db.prepare(`UPDATE memory_jobs SET status='running',attempts=attempts+1,lease_token=?,lease_until_ms=? WHERE job_id=?`)
        .run(leaseToken, atMs + LEASE_MS, row.job_id)
      return { id: String(row.job_id), leaseToken, attempts: Number(row.attempts) + 1, source: JSON.parse(String(row.payload)) }
    })
  }

  renew(claim: StoryMemoryClaim, atMs: number): boolean {
    return this.db.prepare(`UPDATE memory_jobs SET lease_until_ms=? WHERE job_id=? AND lease_token=? AND status='running' AND lease_until_ms>?`)
      .run(atMs + LEASE_MS, claim.id, claim.leaseToken, atMs).changes === 1
  }

  discard(claim: StoryMemoryClaim): boolean {
    return this.db.prepare(`UPDATE memory_jobs SET status='obsolete',lease_token=NULL,lease_until_ms=NULL WHERE job_id=? AND lease_token=? AND status='running'`)
      .run(claim.id, claim.leaseToken).changes === 1
  }

  private claimed(claim: StoryMemoryClaim, atMs: number): StoryMemorySourceChange | null {
    const row = this.db.prepare(`SELECT j.job_id,j.status,j.lease_token,j.lease_until_ms,j.attempts,c.payload FROM memory_jobs j
      JOIN source_commit_receipts c ON c.job_id=j.job_id
      JOIN source_heads h ON h.branch_id=j.branch_id AND h.source_id=j.source_id AND h.revision_id=j.revision_id
      WHERE j.job_id=?`).get(claim.id) as unknown as JobRow | undefined
    if (row?.status !== 'running' || row.lease_token !== claim.leaseToken || (row.lease_until_ms ?? 0) <= atMs) return null
    return JSON.parse(row.payload) as StoryMemorySourceChange
  }

  /** 文本、证据、租约与最新来源必须全部相符，候选可一次性提交。 */
  publish(claim: StoryMemoryClaim, text: string, facts: readonly StoryMemoryFact[], atMs: number): 'committed' | 'stale' | 'invalid' {
    return storyMemoryTransaction(this.db, () => {
      const source = this.claimed(claim, atMs)
      if (!source) return 'stale'
      if (sha(text) !== source.contentHash || !Array.isArray(facts) || facts.length > 64
        || !facts.every(fact => validFact(fact, text, source) && this.validFactReferences(source.storyBranchId, fact))) return 'invalid'
      for (const fact of facts) this.insertFact(source, fact, atMs)
      this.db.prepare(`UPDATE memory_jobs SET status='committed',lease_token=NULL,lease_until_ms=NULL,error_code=NULL WHERE job_id=?`).run(claim.id)
      return 'committed'
    })
  }

  fail(claim: StoryMemoryClaim, code: 'generation_failed' | 'invalid_candidate' | 'source_unavailable', atMs: number): boolean {
    return storyMemoryTransaction(this.db, () => {
      if (!this.claimed(claim, atMs)) return false
      const delay = RETRY_DELAYS[claim.attempts - 1]
      this.db.prepare(`UPDATE memory_jobs SET status=?,next_run_at_ms=?,lease_token=NULL,lease_until_ms=NULL,error_code=? WHERE job_id=?`)
        .run(delay === undefined ? 'failed' : 'pending', atMs + (delay ?? 0), code, claim.id)
      return true
    })
  }

  retry(branch: string, jobId: string, atMs: number): boolean {
    return this.db.prepare(`UPDATE memory_jobs SET status='pending',attempts=0,next_run_at_ms=?,error_code=NULL
      WHERE branch_id=? AND job_id=? AND status='failed'`).run(atMs, branch, jobId).changes === 1
  }

  /** 角色来源 ID 稳定，改名将旧名称保留为可追溯别名。 */
  upsertEntity(branch: string, entityId: string, kind: string, name: string, aliases: readonly string[] = []): boolean {
    if (![branch, entityId, kind, name].every(hasIdentity)) return false
    return storyMemoryTransaction(this.db, () => {
      const old = this.db.prepare('SELECT name,kind FROM entities WHERE branch_id=? AND entity_id=?').get(branch, entityId)
      if (old && old.kind !== kind) return false
      this.db.prepare(`INSERT INTO entities(branch_id,entity_id,kind,name) VALUES (?,?,?,?)
        ON CONFLICT(branch_id,entity_id) DO UPDATE SET name=excluded.name`).run(branch, entityId, kind, name)
      const add = this.db.prepare('INSERT OR IGNORE INTO entity_aliases VALUES (?,?,?)')
      if (old && old.name !== name) add.run(branch, entityId, old.name)
      for (const alias of aliases) if (hasIdentity(alias) && alias !== name) add.run(branch, entityId, alias)
      return true
    })
  }

  resolveCharacter(branch: string, name: string): string | null {
    const matches = this.db.prepare(`SELECT e.entity_id FROM entities e WHERE e.branch_id=? AND e.kind='character'
      AND (e.name=? OR EXISTS (SELECT 1 FROM entity_aliases a WHERE a.branch_id=e.branch_id AND a.entity_id=e.entity_id AND a.alias=?)) LIMIT 2`)
      .all(branch, name, name)
    return matches.length === 1 ? String(matches[0].entity_id) : null
  }

  /** 人工裁决必须在候选仍属当前正文时提交。 */
  resolveConflict(branch: string, candidateId: string, choice: 'keep-current' | 'accept-candidate', atMs: number): boolean {
    return storyMemoryTransaction(this.db, () => {
      const candidate = this.db.prepare(`SELECT 1 FROM memory_versions v JOIN source_heads h ON h.branch_id=v.branch_id
        AND h.source_id=v.source_id AND h.revision_id=v.revision_id
        WHERE v.branch_id=? AND v.version_id=? AND v.status='disputed'`).get(branch, candidateId)
      if (!candidate) return false
      if (choice === 'keep-current' && this.conflictAlternatives(branch, candidateId).length === 0) return false
      if (choice === 'accept-candidate') {
        const proposed = this.getFact(candidateId)
        if (!proposed) return false
        const remember = this.db.prepare('INSERT OR IGNORE INTO memory_conflicts(candidate_id,current_id) VALUES (?,?)')
        for (const current of this.findFactConflicts(branch, proposed)) remember.run(candidateId, current.version_id)
        this.db.prepare(`WITH RECURSIVE affected(id) AS (
          SELECT d.child_version_id FROM memory_dependencies d JOIN memory_conflicts c ON c.current_id=d.parent_version_id
          WHERE c.candidate_id=? AND c.resolution IS NULL
          UNION SELECT d.child_version_id FROM memory_dependencies d JOIN affected a ON d.parent_version_id=a.id
        ) UPDATE memory_versions SET status='stale' WHERE branch_id=? AND version_id IN (SELECT id FROM affected)
          AND status IN ('active','candidate','disputed')`).run(candidateId, branch)
        this.db.prepare(`UPDATE memory_versions SET status='superseded' WHERE branch_id=? AND status='active' AND version_id IN
          (SELECT current_id FROM memory_conflicts WHERE candidate_id=? AND resolution IS NULL)`).run(branch, candidateId)
      }
      this.db.prepare(`UPDATE memory_versions SET status=?,authority='confirmed' WHERE version_id=?`)
        .run(choice === 'accept-candidate' ? 'active' : 'rejected', candidateId)
      this.db.prepare('UPDATE memory_conflicts SET resolution=?,resolved_at_ms=? WHERE candidate_id=? AND resolution IS NULL')
        .run(choice, atMs, candidateId)
      return true
    })
  }

  listJobs(branch: string, limit: number) {
    return this.db.prepare(`SELECT j.job_id AS id,j.status,j.attempts,j.next_run_at_ms AS nextRunAtMs,j.error_code AS errorCode,
      j.source_id AS sourceId,j.revision_id AS revisionId,s.story_seq AS storySeq FROM memory_jobs j
      JOIN source_revisions s ON s.branch_id=j.branch_id AND s.source_id=j.source_id AND s.revision_id=j.revision_id
      WHERE j.branch_id=? ORDER BY s.source_seq DESC LIMIT ?`).all(branch, Math.min(200, Math.max(0, limit)))
  }

  private validFactReferences(branch: string, fact: StoryMemoryFact): boolean {
    if (fact.entityId && !this.db.prepare('SELECT 1 FROM entities WHERE branch_id=? AND entity_id=?').get(branch, fact.entityId)) return false
    return (fact.dependencies ?? []).every(id => this.db.prepare(`SELECT 1 FROM memory_versions WHERE branch_id=? AND version_id=? AND status='active'`).get(branch, id))
  }

  private findFactConflicts(branch: string, fact: StoryMemoryFact) {
    return this.db.prepare(`SELECT v.version_id FROM memory_items i JOIN memory_versions v ON v.memory_id=i.memory_id
      JOIN memory_validity d ON d.version_id=v.version_id
      WHERE i.branch_id=? AND i.fact_key=? AND i.kind=? AND i.entity_id IS ? AND v.status='active' AND v.value_text<>?
        AND d.pov_entity_id IS ? AND (? IS NULL OR d.story_from_seq<?) AND (d.story_to_seq IS NULL OR d.story_to_seq>?)`)
      .all(branch, fact.key, fact.kind, fact.entityId ?? null, fact.value, fact.povEntityId ?? null,
        fact.storyToSeq ?? null, fact.storyToSeq ?? null, fact.storyFromSeq)
  }

  private insertFact(source: StoryMemorySourceChange, fact: StoryMemoryFact, atMs: number): void {
    const branch = source.storyBranchId
    const memoryId = randomUUID()
    const versionId = randomUUID()
    const conflicts = this.findFactConflicts(branch, fact)
    this.db.prepare(`INSERT INTO memory_items(memory_id,branch_id,fact_key,kind,entity_id,created_at_ms) VALUES (?,?,?,?,?,?)`)
      .run(memoryId, branch, fact.key, fact.kind, fact.entityId ?? null, atMs)
    this.db.prepare(`INSERT INTO memory_versions(version_id,memory_id,branch_id,source_id,revision_id,value_text,authority,status,extractor_version,created_at_ms)
      VALUES (?,?,?,?,?,?,'machine',?,?,?)`)
      .run(versionId, memoryId, branch, source.sourceId, source.revisionId, fact.value, conflicts.length ? 'disputed' : 'active', EXTRACTOR_VERSION, atMs)
    const evidence = fact.evidence
    this.db.prepare('INSERT INTO memory_evidence VALUES (?,?,?,?,?)').run(versionId, evidence.quote, sha(evidence.quote), evidence.startOffset, evidence.endOffset)
    this.db.prepare('INSERT INTO memory_validity VALUES (?,?,?,?,?)')
      .run(versionId, fact.storyFromSeq, fact.storyToSeq ?? null, fact.revealedAtSeq ?? null, fact.povEntityId ?? null)
    for (const parent of new Set(fact.dependencies ?? [])) this.db.prepare('INSERT INTO memory_dependencies VALUES (?,?)').run(versionId, parent)
    for (const sibling of conflicts) this.db.prepare('INSERT INTO memory_conflicts(candidate_id,current_id) VALUES (?,?)').run(versionId, sibling.version_id)
  }

  readFacts(query: StoryMemoryQuery): StoryMemoryFactView[] {
    if (query.projectId !== this.projectId || !isEventSequence(query.sourceWatermark) || !isEventSequence(query.acceptedThroughSeq)) return []
    const rows = this.db.prepare(`${SELECT_FACT}
      JOIN source_heads h ON h.branch_id=s.branch_id AND h.source_id=s.source_id AND h.revision_id=s.revision_id
      WHERE v.branch_id=? AND v.status='active' AND s.source_seq<=? AND s.story_seq<=?
        AND d.story_from_seq<=? AND (d.story_to_seq IS NULL OR d.story_to_seq>?)
        AND (d.revealed_at_seq IS NULL OR d.revealed_at_seq<=?) AND (d.pov_entity_id IS NULL OR d.pov_entity_id=?)
        AND (? IS NULL OR i.entity_id=?)
        AND (? = 0 OR (i.kind IN ('event','state','relationship','item_ownership','knowledge') AND EXISTS (
          SELECT 1 FROM entities e WHERE e.branch_id=i.branch_id AND e.entity_id=i.entity_id AND e.kind='character'
        )))
      ORDER BY i.pinned DESC,d.story_from_seq DESC,s.source_seq DESC,v.version_id DESC LIMIT ?`)
      .all(query.storyBranchId, query.sourceWatermark, query.acceptedThroughSeq, query.acceptedThroughSeq, query.acceptedThroughSeq,
        query.acceptedThroughSeq, query.povEntityId ?? null, query.entityId ?? null, query.entityId ?? null,
        query.characterFactsOnly ? 1 : 0,
        Math.min(500, Math.max(0, query.limit))) as unknown as FactRow[]
    return rows.map(row => this.factView(row))
  }

  listConflicts(branch: string, limit: number, entityId?: string) {
    const rows = this.db.prepare(`SELECT c.candidate_id,c.current_id FROM memory_conflicts c
      JOIN memory_versions v ON v.version_id=c.candidate_id
      JOIN memory_items i ON i.memory_id=v.memory_id
      WHERE v.branch_id=? AND v.status='disputed' AND c.resolution IS NULL
        AND (? IS NULL OR i.entity_id=?)
      ORDER BY v.created_at_ms DESC,c.candidate_id DESC,c.current_id DESC LIMIT ?`)
      .all(branch, entityId ?? null, entityId ?? null, Math.min(200, Math.max(0, limit)))
    return rows.flatMap(row => {
      const candidate = this.getFact(String(row.candidate_id))
      const current = this.getFact(String(row.current_id))
      return candidate && current ? [{ candidate, current }] : []
    })
  }

  conflictCandidate(branch: string, id: string): StoryMemoryFactView | null {
    const item = this.getFact(id)
    return item?.status === 'disputed' && item.source.storyBranchId === branch ? item : null
  }

  conflictAlternatives(branch: string, id: string): StoryMemoryFactView[] {
    const rows = this.db.prepare(`${SELECT_FACT}
      JOIN source_heads h ON h.branch_id=s.branch_id AND h.source_id=s.source_id AND h.revision_id=s.revision_id
      WHERE v.branch_id=? AND v.status='active' AND v.version_id IN (
        SELECT current_id FROM memory_conflicts WHERE candidate_id=? AND resolution IS NULL
      ) LIMIT 30`).all(branch, id) as unknown as FactRow[]
    return rows.map(row => this.factView(row))
  }

  /** 导出当前分支的事实版本、证据和裁决。旧文件候选仍带独立标记。 */
  exportLedger(branch: string) {
    const versions = this.db.prepare(`${SELECT_FACT} WHERE v.branch_id=? ORDER BY s.source_seq,v.version_id LIMIT 20001`)
      .all(branch) as unknown as FactRow[]
    const legacy = this.listLegacy(100)
    const conflicts = this.db.prepare(`SELECT c.* FROM memory_conflicts c JOIN memory_versions v ON v.version_id=c.candidate_id
      WHERE v.branch_id=? ORDER BY c.candidate_id,c.current_id LIMIT 20001`).all(branch)
    const worksets = this.db.prepare(`SELECT conversation_id,conversation_branch_id,task_id,revision,status,snapshot_json,updated_at_ms,archived_at_ms
      FROM memory_worksets WHERE project_id=? AND story_branch_id=? ORDER BY id LIMIT 20001`).all(this.projectId, branch)
    return {
      versions: versions.slice(0, 20000).map(row => this.factView(row)), legacy,
      conflicts: conflicts.slice(0, 20000),
      worksets: worksets.slice(0, 20000).map(({ snapshot_json, ...row }) => ({ ...row, snapshot: JSON.parse(String(snapshot_json)) })),
      truncated: [versions, conflicts, worksets].some(records => records.length > 20000) || legacy.length === 100,
    }
  }

  private getFact(versionId: string): StoryMemoryFactView | null {
    const row = this.db.prepare(`${SELECT_FACT} WHERE v.version_id=?`).get(versionId) as unknown as FactRow | undefined
    return row ? this.factView(row) : null
  }

  private factView(row: FactRow): StoryMemoryFactView {
    return {
      memoryId: row.memory_id, versionId: row.version_id, kind: row.kind, key: row.fact_key, value: row.value_text,
      entityId: row.entity_id ?? undefined, status: row.status, authority: row.authority,
      source: { projectId: this.projectId, storyBranchId: row.branch_id, sourceId: row.source_id,
        revisionId: row.revision_id, contentHash: row.content_hash, sourceEventSeq: row.source_seq },
      evidence: { quote: row.quote, startOffset: row.start_offset, endOffset: row.end_offset },
      storyFromSeq: row.story_from_seq, storyToSeq: row.story_to_seq ?? undefined,
      revealedAtSeq: row.revealed_at_seq ?? undefined, povEntityId: row.pov_entity_id ?? undefined,
    }
  }
}
