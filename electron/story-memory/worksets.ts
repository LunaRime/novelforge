import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { hasIdentity, isEventSequence } from '../../src/core/domain/source-identity'

export const WORKSET_SCHEMA_V1 = `
  CREATE TABLE IF NOT EXISTS memory_worksets (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    story_branch_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    conversation_branch_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    source_set_hash TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    status TEXT NOT NULL CHECK (status IN ('active', 'stale', 'archived')),
    snapshot_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    archived_at_ms INTEGER,
    UNIQUE (project_id, story_branch_id, conversation_id, conversation_branch_id, task_id, source_set_hash)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS memory_worksets_current
    ON memory_worksets (project_id, story_branch_id, conversation_id, conversation_branch_id, task_id)
    WHERE status IN ('active', 'stale');
  CREATE INDEX IF NOT EXISTS memory_worksets_expiry ON memory_worksets (project_id, archived_at_ms) WHERE status = 'archived';

  CREATE TABLE IF NOT EXISTS memory_workset_sources (
    workset_id INTEGER NOT NULL REFERENCES memory_worksets(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('accepted', 'draft')),
    source_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    PRIMARY KEY (workset_id, kind, source_id, revision_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_workset_source_lookup
    ON memory_workset_sources (kind, source_id, revision_id, workset_id);
  CREATE TABLE IF NOT EXISTS memory_workset_conversation_heads (
    project_id TEXT NOT NULL,
    story_branch_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    conversation_branch_id TEXT NOT NULL,
    conversation_revision INTEGER NOT NULL,
    PRIMARY KEY (project_id, story_branch_id, conversation_id, conversation_branch_id)
  ) STRICT;
`

export interface MemoryWorksetScope {
  projectId: string
  storyBranchId: string
  conversationId: string
  conversationBranchId: string
  taskId: string
}

export interface MemoryWorksetKey extends MemoryWorksetScope {
  sourceRevisionSetHash: string
}

export interface MemoryWorksetSource {
  kind: 'accepted' | 'draft'
  sourceId: string
  revisionId: string
  contentHash: string
}

export interface MemoryWorksetReceipt {
  kind: 'tool' | 'draft' | 'formal'
  receiptId: string
}

export interface MemoryWorksetSnapshot {
  goal: string
  constraints: string[]
  receipts: MemoryWorksetReceipt[]
  nextSteps: string[]
  unresolved: string[]
  sources: MemoryWorksetSource[]
}

export interface MemoryWorksetVerifier {
  sourceCurrent(source: MemoryWorksetSource): boolean
  receiptCurrent(receipt: MemoryWorksetReceipt): boolean
}

export type MemoryWorksetReadResult =
  | { status: 'missing' | 'invalid' }
  | { status: 'stale'; key: MemoryWorksetKey; revision: number; reason: 'source' | 'receipt' }
  | { status: 'active' | 'archived'; key: MemoryWorksetKey; revision: number; updatedAtMs: number; snapshot: MemoryWorksetSnapshot }

type WorksetWriteResult = { status: 'saved'; revision: number } | { status: 'invalid' | 'stale' | 'conflict' }
type WorksetPut = { key: MemoryWorksetKey; snapshot: MemoryWorksetSnapshot; expectedRevision: number | null; atMs: number }
type WorksetConversationScope = Omit<MemoryWorksetScope, 'taskId'>
type WorksetConversationProjection = {
  taskId: string
  snapshot: MemoryWorksetSnapshot
  complete: boolean
}
type WorksetRow = { id: number; source_set_hash: string; revision: number; status: 'active' | 'stale' | 'archived'; snapshot_json: string; updated_at_ms: number }

const MAX_REFERENCES = 128
const MAX_TEXT_LENGTH = 2_000
const VALID_HASH = /^[0-9a-f]{64}$/u

function isWorksetId(value: unknown): value is string {
  return hasIdentity(value) && value.length <= 256
}

function scopeValues(scope: MemoryWorksetScope): [string, string, string, string, string] {
  return [scope.projectId, scope.storyBranchId, scope.conversationId, scope.conversationBranchId, scope.taskId]
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH
}

function isTextList(values: unknown): values is string[] {
  return Array.isArray(values) && values.length <= MAX_REFERENCES && values.every(isText)
}

function validSource(source: MemoryWorksetSource): boolean {
  return (source?.kind === 'accepted' || source?.kind === 'draft') && isWorksetId(source.sourceId)
    && isWorksetId(source.revisionId) && typeof source.contentHash === 'string' && VALID_HASH.test(source.contentHash)
}

function validReceipt(receipt: MemoryWorksetReceipt): boolean {
  return (receipt?.kind === 'tool' || receipt?.kind === 'draft' || receipt?.kind === 'formal') && isWorksetId(receipt.receiptId)
}

/** 来源顺序与传入对象的属性次序不改变工作集身份。 */
export function memoryWorksetSourceHash(sources: readonly MemoryWorksetSource[]): string {
  const rows = sources.map(({ kind, sourceId, revisionId, contentHash }) => JSON.stringify([kind, sourceId, revisionId, contentHash])).sort()
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

function normalizeSnapshot(value: MemoryWorksetSnapshot): MemoryWorksetSnapshot | null {
  if (!value || !isText(value.goal) || !hasIdentity(value.goal) || !isTextList(value.constraints)
    || !isTextList(value.nextSteps) || !isTextList(value.unresolved)
    || !Array.isArray(value.sources) || value.sources.length > MAX_REFERENCES || !value.sources.every(validSource)
    || !Array.isArray(value.receipts) || value.receipts.length > MAX_REFERENCES || !value.receipts.every(validReceipt)) return null
  const sourceIds = new Set(value.sources.map(source => JSON.stringify([source.kind, source.sourceId, source.revisionId])))
  if (sourceIds.size !== value.sources.length) return null
  return { goal: value.goal, constraints: [...value.constraints], nextSteps: [...value.nextSteps], unresolved: [...value.unresolved],
    sources: value.sources.map(({ kind, sourceId, revisionId, contentHash }) => ({ kind, sourceId, revisionId, contentHash })),
    receipts: value.receipts.map(({ kind, receiptId }) => ({ kind, receiptId })) }
}

function blockedBy(snapshot: MemoryWorksetSnapshot, verifier: MemoryWorksetVerifier): 'source' | 'receipt' | undefined {
  if (snapshot.sources.some(source => verifier.sourceCurrent(source) !== true)) return 'source'
  if (snapshot.receipts.some(receipt => verifier.receiptCurrent(receipt) !== true)) return 'receipt'
}

export class MemoryWorksets {
  constructor(private readonly db: DatabaseSync, private readonly projectId: string) {}

  private validScope(scope: MemoryWorksetScope): boolean {
    return !!scope && scope.projectId === this.projectId && scopeValues(scope).every(isWorksetId)
  }

  private validKey(key: MemoryWorksetKey): boolean {
    return this.validScope(key) && typeof key.sourceRevisionSetHash === 'string' && VALID_HASH.test(key.sourceRevisionSetHash)
  }

  private currentRow(scope: MemoryWorksetScope): WorksetRow | undefined {
    return this.db.prepare(`
      SELECT id, source_set_hash, revision, status, snapshot_json, updated_at_ms FROM memory_worksets
      WHERE project_id = ? AND story_branch_id = ? AND conversation_id = ? AND conversation_branch_id = ? AND task_id = ?
        AND status IN ('active', 'stale')
    `).get(...scopeValues(scope)) as WorksetRow | undefined
  }

  private rowForKey(key: MemoryWorksetKey): WorksetRow | undefined {
    return this.db.prepare(`
      SELECT id, source_set_hash, revision, status, snapshot_json, updated_at_ms FROM memory_worksets
      WHERE project_id = ? AND story_branch_id = ? AND conversation_id = ? AND conversation_branch_id = ? AND task_id = ?
        AND source_set_hash = ?
    `).get(...scopeValues(key), key.sourceRevisionSetHash) as WorksetRow | undefined
  }

  private projectRow(scope: MemoryWorksetScope, row: WorksetRow | undefined, verifier: MemoryWorksetVerifier): MemoryWorksetReadResult {
    if (!row) return { status: 'missing' }
    const key = { projectId: scope.projectId, storyBranchId: scope.storyBranchId, conversationId: scope.conversationId,
      conversationBranchId: scope.conversationBranchId, taskId: scope.taskId, sourceRevisionSetHash: row.source_set_hash }
    const { revision, status } = row
    if (status === 'stale') return { status, key, revision, reason: 'source' }
    let snapshot: MemoryWorksetSnapshot | null
    try { snapshot = normalizeSnapshot(JSON.parse(row.snapshot_json) as MemoryWorksetSnapshot) }
    catch { return { status: 'invalid' } }
    if (!snapshot || memoryWorksetSourceHash(snapshot.sources) !== row.source_set_hash) return { status: 'invalid' }
    // 工作集记录的完成状态不能代替工具或正文的正式回执。
    const reason = blockedBy(snapshot, verifier)
    if (reason) return { status: 'stale', key, revision, reason }
    return { status, key, revision, snapshot, updatedAtMs: row.updated_at_ms }
  }

  read(key: MemoryWorksetKey, verifier: MemoryWorksetVerifier): MemoryWorksetReadResult {
    if (!this.validKey(key)) return { status: 'invalid' }
    return this.projectRow(key, this.rowForKey(key), verifier)
  }

  readCurrent(scope: MemoryWorksetScope, verifier: MemoryWorksetVerifier): MemoryWorksetReadResult {
    if (!this.validScope(scope)) return { status: 'invalid' }
    return this.projectRow(scope, this.currentRow(scope), verifier)
  }

  /** 投影可在聊天账本已成功提交后补写，较旧的聊天水位不能改变已恢复的工作集。 */
  recordConversationProjection(scope: WorksetConversationScope, conversationRevision: number,
    projection: WorksetConversationProjection | null, atMs: number, verifier: MemoryWorksetVerifier): MemoryWorksetReadResult {
    const conversation = [scope.projectId, scope.storyBranchId, scope.conversationId, scope.conversationBranchId] as const
    if (scope.projectId !== this.projectId || !conversation.every(isWorksetId) || !isEventSequence(conversationRevision)
      || !isEventSequence(atMs)) return { status: 'invalid' }
    const snapshot = projection && normalizeSnapshot(projection.snapshot)
    if (projection && (!snapshot || !isWorksetId(projection.taskId))) return { status: 'invalid' }
    const key: MemoryWorksetKey | null = projection && snapshot ? { ...scope, taskId: projection.taskId,
      sourceRevisionSetHash: memoryWorksetSourceHash(snapshot.sources) } : null

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const head = this.db.prepare(`SELECT conversation_revision FROM memory_workset_conversation_heads
        WHERE project_id=? AND story_branch_id=? AND conversation_id=? AND conversation_branch_id=?`).get(...conversation)
      const previous = Number(head?.conversation_revision ?? -1)
      if (conversationRevision < previous) {
        this.db.exec('COMMIT')
        return { status: 'missing' }
      }
      if (conversationRevision > previous) {
        this.db.prepare(`UPDATE memory_worksets SET status='archived', revision=revision+1, updated_at_ms=?, archived_at_ms=?
          WHERE project_id=? AND story_branch_id=? AND conversation_id=? AND conversation_branch_id=?
            AND status IN ('active','stale') AND (? IS NULL OR task_id<>?)`)
          .run(atMs, atMs, ...conversation, key?.taskId ?? null, key?.taskId ?? null)

        if (key && snapshot && this.rowForKey(key)?.status !== 'archived') {
          const result = this.putLocked(key, snapshot, this.currentRow(key)?.revision ?? null, atMs, verifier)
          if (result.status !== 'saved') {
            this.db.exec('ROLLBACK')
            return this.read(key, verifier)
          }
          if (projection?.complete) this.archive(key, result.revision, atMs)
        }
        this.db.prepare(`INSERT INTO memory_workset_conversation_heads VALUES (?,?,?,?,?)
          ON CONFLICT(project_id,story_branch_id,conversation_id,conversation_branch_id)
          DO UPDATE SET conversation_revision=excluded.conversation_revision`).run(...conversation, conversationRevision)
      }
      this.db.exec('COMMIT')
      return key ? this.read(key, verifier) : { status: 'missing' }
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 保留原错误。 */ }
      throw error
    }
  }

  put(input: WorksetPut, verifier: MemoryWorksetVerifier): WorksetWriteResult {
    if (!input || !this.validKey(input.key) || !isEventSequence(input.atMs)
      || (input.expectedRevision !== null && (!isEventSequence(input.expectedRevision) || input.expectedRevision === 0))) return { status: 'invalid' }
    const { key, atMs, expectedRevision } = input
    const snapshot = normalizeSnapshot(input.snapshot)
    if (!snapshot || memoryWorksetSourceHash(snapshot.sources) !== key.sourceRevisionSetHash) return { status: 'invalid' }

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.putLocked(key, snapshot, expectedRevision, atMs, verifier)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 保留触发失败的原始错误。 */ }
      throw error
    }
  }

  private putLocked(key: MemoryWorksetKey, snapshot: MemoryWorksetSnapshot, expectedRevision: number | null, atMs: number,
    verifier: MemoryWorksetVerifier): WorksetWriteResult {
    const current = this.currentRow(key)
    if ((current?.revision ?? null) !== expectedRevision) return { status: 'conflict' }
    const existing = this.rowForKey(key)
    if (existing?.status === 'archived') return { status: 'conflict' }
    if (blockedBy(snapshot, verifier)) return { status: 'stale' }
    if (current && atMs < current.updated_at_ms) return { status: 'conflict' }
    const revision = (current?.revision ?? 0) + 1
    const payload = JSON.stringify(snapshot)
    if (existing) {
      // 来源集合已按指纹核对。同一版本集合更新任务内容时沿用原引用行。
      this.db.prepare(`UPDATE memory_worksets SET revision = ?, status = 'active', snapshot_json = ?, updated_at_ms = ? WHERE id = ?`)
        .run(revision, payload, atMs, existing.id)
      return { status: 'saved', revision }
    }

    if (current) this.db.prepare(`UPDATE memory_worksets SET status = 'archived', archived_at_ms = ? WHERE id = ?`).run(atMs, current.id)
    const { lastInsertRowid } = this.db.prepare(`
      INSERT INTO memory_worksets (project_id, story_branch_id, conversation_id, conversation_branch_id, task_id, source_set_hash,
        revision, status, snapshot_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(...scopeValues(key), key.sourceRevisionSetHash, revision, payload, atMs)
    const insert = this.db.prepare('INSERT INTO memory_workset_sources (workset_id, kind, source_id, revision_id) VALUES (?, ?, ?, ?)')
    for (const source of snapshot.sources) insert.run(lastInsertRowid, source.kind, source.sourceId, source.revisionId)
    return { status: 'saved', revision }
  }

  archive(key: MemoryWorksetKey, expectedRevision: number, atMs: number): WorksetWriteResult {
    if (!this.validKey(key) || !isEventSequence(expectedRevision) || expectedRevision === 0 || !isEventSequence(atMs)) return { status: 'invalid' }
    const result = this.db.prepare(`
      UPDATE memory_worksets SET status = 'archived', revision = revision + 1, updated_at_ms = ?, archived_at_ms = ?
      WHERE project_id = ? AND story_branch_id = ? AND conversation_id = ? AND conversation_branch_id = ? AND task_id = ?
        AND source_set_hash = ? AND revision = ? AND updated_at_ms <= ? AND status IN ('active', 'stale')
    `).run(atMs, atMs, ...scopeValues(key), key.sourceRevisionSetHash, expectedRevision, atMs)
    return result.changes ? { status: 'saved', revision: expectedRevision + 1 } : { status: 'conflict' }
  }

  invalidateDraft(storyBranchId: string, sourceId: string, revisionId: string): number {
    if (![storyBranchId, sourceId, revisionId].every(isWorksetId)) return 0
    return Number(this.db.prepare(`
      UPDATE memory_worksets SET status = 'stale', revision = revision + 1
      WHERE project_id = ? AND story_branch_id = ? AND status = 'active' AND id IN (
        SELECT workset_id FROM memory_workset_sources WHERE kind = 'draft' AND source_id = ? AND revision_id = ?
      )
    `).run(this.projectId, storyBranchId, sourceId, revisionId).changes)
  }

  /** 重开时按当前权威版本核销旧依赖。没有可编辑版本时全部失效。 */
  invalidateOtherDraftRevisions(storyBranchId: string, sourceId: string, currentRevision: string | null): number {
    if (![storyBranchId, sourceId].every(isWorksetId) || (currentRevision !== null && !isWorksetId(currentRevision))) return 0
    return Number(this.db.prepare(`
      UPDATE memory_worksets SET status = 'stale', revision = revision + 1
      WHERE project_id = ? AND story_branch_id = ? AND status = 'active' AND id IN (
        SELECT workset_id FROM memory_workset_sources WHERE kind = 'draft' AND source_id = ?
          AND (? IS NULL OR revision_id <> ?)
      )
    `).run(this.projectId, storyBranchId, sourceId, currentRevision, currentRevision).changes)
  }

  /** 按上层提供的保留期限清理已归档副本，聊天事件、草稿与回执仍由各来源保留。 */
  expire(cutoffAtMs: number): number {
    if (!isEventSequence(cutoffAtMs)) return 0
    return Number(this.db.prepare(`
      DELETE FROM memory_worksets WHERE project_id = ? AND status = 'archived' AND archived_at_ms <= ?
    `).run(this.projectId, cutoffAtMs).changes)
  }
}
