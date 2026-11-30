import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  hasIdentity, isChatBranchSnapshot, isEventSequence, isPreparedChatCheckpoint,
  type ChatBranchKey, type ChatBranchSnapshot, type ConversationAppendResult, type ConversationBlobRef,
  type ConversationCheckpointPort, type ConversationCheckpointResult,
  type ConversationEvent, type ConversationEventInput, type NewChatBranch, type PreparedChatCheckpoint,
} from '../../src/core'
import { ConversationBlobStore, isConversationBlobRef } from './blob-store'
import { LEGACY_CHAT_BRANCH_ID, hashLegacyMessagePayloads, type LegacyArchiveManifest, type PreparedLegacyArchive } from './legacy-archive-types'
import { migrateConversationSchema, withConversationTransaction } from './schema'
import { legacyPilotView, parsePilotArchive, pilotArchiveEvents, pilotForkView, recoverPilotOriginalView, rehashPilotOriginals, verifyPilotCheckpoint } from './pilot-archive'
import { collectPilotLegacyToolReferences, collectPilotToolReferences, rewritePilotToolReferences, type PilotLegacyToolResultReference } from './pilot-tool-references'
import type { ConversationPilotFork, ConversationPilotRead, ConversationPilotWrite, ConversationPilotWriteResult } from '../../src/shared/conversation-pilot'
import type { ExperienceScope } from '../../src/shared/experience-learning'
import { getAgentResultHash, isAgentResultConversationId, isAgentResultSourceHash, type AgentResultReference } from '../../src/shared/agent-result-reference'
import { computePrefixFingerprint } from '../../src/shared/agent-record-fingerprint'

type HeadRow = { project_id: string | null; revision: number; event_watermark: number }
type AppendRow = { request_hash: string; result_revision: number; result_watermark: number }
type EventRow = { seq: number; event_id: string; event_json: string; event_hash: string }
type CheckpointRow = { intent_json: string; intent_hash: string; committed_revision: number | null }
type CheckpointIntent = { checkpoint: PreparedChatCheckpoint; summary: ConversationBlobRef }
type LegacyImportRow = { manifest_json: string; manifest_hash: string }
type PilotRow = { branch_id: string; archive_ref: string; originals_ref: string | null; deleted: number }
type PilotOriginalsRef = ConversationBlobRef & { batches?: Record<string, ConversationBlobRef> }
type PilotToolVerifier = (reference: AgentResultReference | PilotLegacyToolResultReference) => Buffer | null
export type ExperienceScan = { id: string; projectId: string | null; revision: number }

type CheckpointStageResult = { status: 'staged' | 'already-staged' | 'invalid-source' | 'unavailable-blob' | 'conflict' }
type ActiveCheckpoint = CheckpointIntent & { committedRevision: number }

const hashText = (text: string) => createHash('sha256').update(text).digest('hex')
const eventKinds = ['message', 'message-edited', 'message-deleted', 'tool-receipt', 'archive-view']
const roles = ['system', 'user', 'assistant', 'tool']

function validBranch(branch: NewChatBranch): boolean {
  return hasIdentity(branch.conversationId) && hasIdentity(branch.branchId)
    && (branch.projectId === null || hasIdentity(branch.projectId))
}

function encodeEvent(event: ConversationEventInput): string | null {
  if (!event || !hasIdentity(event.eventId) || !eventKinds.includes(event.kind)
      || (event.role !== null && !roles.includes(event.role)) || !isEventSequence(event.createdAtMs)) return null
  const payload = event.payload
  if (payload?.kind === 'inline' && typeof payload.text === 'string') {
    return JSON.stringify({ eventId: event.eventId, kind: event.kind, role: event.role, createdAtMs: event.createdAtMs,
      payload: { kind: 'inline', text: payload.text } })
  }
  if (payload?.kind !== 'blob' || !isConversationBlobRef(payload.ref)) return null
  // 固定序列化字段和顺序，避免属性顺序或展示元数据改变重试身份。
  return JSON.stringify({ eventId: event.eventId, kind: event.kind, role: event.role, createdAtMs: event.createdAtMs,
    payload: { kind: 'blob', ref: { sha256: payload.ref.sha256, bytes: payload.ref.bytes } } })
}

function toSnapshot(key: ChatBranchKey, head: HeadRow): ChatBranchSnapshot {
  return {
    kind: 'chat', conversationId: key.conversationId, branchId: key.branchId,
    projectId: head.project_id, revision: head.revision, eventWatermark: head.event_watermark,
  }
}

function checkpointIdentity(checkpoint: PreparedChatCheckpoint): PreparedChatCheckpoint {
  const { source, checkpointId, firstEventSeq, lastEventSeq, sourceManifestHash } = checkpoint
  return {
    checkpointId,
    source: toSnapshot(source, {
      project_id: source.projectId, revision: source.revision, event_watermark: source.eventWatermark,
    }),
    firstEventSeq, lastEventSeq, sourceManifestHash,
  }
}

function readCheckpointIntent(row: CheckpointRow): CheckpointIntent | null {
  if (hashText(row.intent_json) !== row.intent_hash) return null
  try {
    const intent = JSON.parse(row.intent_json) as CheckpointIntent
    return intent && isPreparedChatCheckpoint(intent.checkpoint) && isConversationBlobRef(intent.summary)
      ? intent : null
  } catch {
    return null
  }
}

export class ConversationRepository implements ConversationCheckpointPort {
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly blobs: ConversationBlobStore,
    private readonly migrationBackups: ConversationBlobStore,
  ) {}

  close(): void {
    if (this.closed) return
    this.db.close()
    this.closed = true
  }

  createChat(branch: NewChatBranch): ChatBranchSnapshot | null {
    if (!validBranch(branch)) return null
    return withConversationTransaction(this.db, () => {
      const head = this.readSnapshot(branch)
      if (head) return head.projectId === branch.projectId ? head : null
      const existing = this.db.prepare('SELECT 1 FROM conversations WHERE conversation_id = ?').get(branch.conversationId)
      if (existing) return null
      return this.createRootChat(branch)
    })
  }

  readSnapshot(key: ChatBranchKey): ChatBranchSnapshot | null {
    const row = this.db.prepare(`
      SELECT c.project_id, c.revision, b.event_watermark
      FROM conversation_branches b JOIN conversations c ON c.conversation_id = b.conversation_id
      WHERE b.conversation_id = ? AND b.branch_id = ?
    `).get(key.conversationId, key.branchId) as HeadRow | undefined
    return row ? toSnapshot(key, row) : null
  }

  storeBlob(bytes: Uint8Array): ConversationBlobRef {
    return this.blobs.store(bytes)
  }

  readBlob(ref: ConversationBlobRef): Buffer | null {
    return this.blobs.read(ref)
  }

  private pilotRow(id: string): PilotRow | undefined {
    return this.db.prepare('SELECT branch_id, archive_ref, originals_ref, deleted FROM conversation_pilots WHERE conversation_id = ?')
      .get(id) as PilotRow | undefined
  }

  isPilot(id: string): boolean { return !!this.pilotRow(id) }

  listPilots(): Array<{ id: string; title: string; updatedAt: number; deleted: boolean }> {
    const rows = this.db.prepare('SELECT conversation_id AS id, title, updated_at AS updatedAt, deleted FROM conversation_pilots')
      .all() as Array<{ id: string; title: string; updatedAt: number; deleted: number }>
    return rows.map(row => ({ ...row, deleted: row.deleted === 1 }))
  }

  private readPilotBlob(value: string): string | null {
    return this.readPilotBytes(value)?.toString('utf8') ?? null
  }

  private readPilotBytes(value: string, expectedHash?: string): Buffer | null {
    try {
      const ref = JSON.parse(value) as ConversationBlobRef | null
      return isConversationBlobRef(ref) && (!expectedHash || ref.sha256 === expectedHash) ? this.readBlob(ref) : null
    } catch { return null }
  }

  private storePilotOriginals(text: string): string {
    const ref: PilotOriginalsRef = this.storeBlob(Buffer.from(text, 'utf8'))
    let parsed: { version?: unknown; batches?: Record<string, unknown> } | null
    try { parsed = JSON.parse(text) } catch { return JSON.stringify(ref) }
    const batches = parsed?.batches
    // 渲染端按此格式写分卷。旧档可能包含额外字段或原始排版，继续保留原始字节。
    if (parsed?.version === 1 && batches && typeof batches === 'object' && !Array.isArray(batches)
        && JSON.stringify({ version: 1, batches }) === text) {
      const entries = Object.entries(batches)
      if (entries.every(([batch, messages]) => /^[1-9]\d*$/.test(batch) && Array.isArray(messages))) {
        ref.batches = Object.fromEntries(entries.map(([batch, messages]) =>
          [batch, this.blobs.store(Buffer.from(JSON.stringify(messages), 'utf8'), { repairCorruptCopy: true })]))
      }
    }
    return JSON.stringify(ref)
  }

  private readPilotOriginals(value: string): string | null {
    let ref: PilotOriginalsRef | null
    try { ref = JSON.parse(value) } catch { return null }
    if (!isConversationBlobRef(ref)) return null
    const whole = this.readBlob(ref)
    if (whole) return whole.toString('utf8')
    if (!ref.batches || typeof ref.batches !== 'object' || Array.isArray(ref.batches)) return null

    // 合并分卷丢失后逐个校验批次，再核对整体字节数和哈希。读取不会覆盖损坏文件。
    const parts: string[] = []
    for (const [batch, part] of Object.entries(ref.batches)) {
      if (!/^[1-9]\d*$/.test(batch)) return null
      const bytes = this.readBlob(part)
      if (!bytes) return null
      parts.push(`${JSON.stringify(batch)}:${bytes.toString('utf8')}`)
    }
    const text = `{"version":1,"batches":{${parts.join(',')}}}`
    return Buffer.byteLength(text) === ref.bytes && hashText(text) === ref.sha256 ? text : null
  }

  readPilot(id: string, verifyCheckpointEvents = true): ConversationPilotRead {
    // 用一个 SQL 语句读取视图和版本，防止另一连接在两次读取之间推进水位。
    const row = this.db.prepare(`
      SELECT p.branch_id, p.archive_ref, p.originals_ref, p.deleted, c.project_id, c.revision, b.event_watermark,
             a.checkpoint_id, k.intent_json, k.intent_hash, k.committed_revision
      FROM conversation_pilots p JOIN conversations c USING (conversation_id)
      JOIN conversation_branches b USING (conversation_id, branch_id)
      LEFT JOIN conversation_active_checkpoints a USING (conversation_id, branch_id)
      LEFT JOIN conversation_checkpoints k ON k.conversation_id = p.conversation_id AND k.branch_id = p.branch_id
        AND k.checkpoint_id = a.checkpoint_id
      WHERE p.conversation_id = ?
    `).get(id) as (PilotRow & HeadRow & CheckpointRow & { checkpoint_id: string | null }) | undefined
    if (!row) return { status: 'legacy' }
    if (row.deleted) return { status: 'deleted' }
    const archive = this.readPilotBlob(row.archive_ref)
    const originals = row.originals_ref ? this.readPilotOriginals(row.originals_ref) : null
    if (archive === null || (row.originals_ref && originals === null)) return { status: 'unavailable' }
    const source = toSnapshot({ conversationId: id, branchId: row.branch_id }, row)
    if (row.checkpoint_id) {
      const intent = row.intent_json && readCheckpointIntent(row)
      if (!intent || intent.checkpoint.checkpointId !== row.checkpoint_id || !this.readBlob(intent.summary)
        || (verifyCheckpointEvents && !this.verifyPilotCheckpointSource(source, intent.checkpoint))) {
        const recovered = this.recoverPilotCheckpoint(source, row.checkpoint_id, archive, originals)
          ?? recoverPilotOriginalView(archive, originals, id)
        return recovered ? { status: 'active', archive: recovered, originals, source, recovered: true } : { status: 'unavailable' }
      }
    }
    return { status: 'active', archive, originals, source }
  }

  private verifyPilotCheckpointSource(live: ChatBranchSnapshot, checkpoint: PreparedChatCheckpoint): boolean {
    const { source, firstEventSeq, lastEventSeq, sourceManifestHash } = checkpoint
    return source.projectId === live.projectId && source.conversationId === live.conversationId && source.branchId === live.branchId
      && this.manifestForRange(source, firstEventSeq, lastEventSeq) === sourceManifestHash
  }

  private recoverPilotCheckpoint(source: ChatBranchSnapshot, invalidId: string, archive: string, originals: string | null): string | null {
    const candidates = this.db.prepare(`SELECT k.intent_json, k.intent_hash, k.committed_revision, p.batch
      FROM conversation_pilot_checkpoints p JOIN conversation_checkpoints k USING (conversation_id, branch_id, checkpoint_id)
      WHERE p.conversation_id = ? AND p.branch_id = ? AND p.checkpoint_id <> ? AND k.committed_revision <= ?
      ORDER BY k.committed_revision DESC`).all(source.conversationId, source.branchId, invalidId, source.revision) as
      Array<CheckpointRow & { batch: number }>
    // 若较新的摘要损坏，优先恢复到仍可验证且仍属于当前视图的检查点。
    for (const row of candidates) {
      const intent = readCheckpointIntent(row)
      const summary = intent && this.readBlob(intent.summary)?.toString('utf8')
      if (!intent || !summary) continue
      if (!this.verifyPilotCheckpointSource(source, intent.checkpoint)) continue
      const view = recoverPilotOriginalView(archive, originals, source.conversationId, { batch: row.batch, summary })
      if (view) return view
    }
    return null
  }

  /** 只有已核验的导入备份与当前旧档一致，才登记 SQLite 作为该会话的写入源。 */
  matchesPilotActivationSource(source: ChatBranchSnapshot, expectedArchive: string): boolean {
    const manifest = this.readLegacyImport(source.conversationId)
    return !!manifest && source.revision === Number(manifest.messageCount > 0) && source.eventWatermark === manifest.messageCount
      && this.readLegacyBackup(manifest.backup.archive)?.equals(Buffer.from(expectedArchive, 'utf8')) === true
  }

  activatePilot(id: string, archive: string, originals: string | null, verify?: PilotToolVerifier): ConversationPilotRead {
    return withConversationTransaction(this.db, () => this.activatePilotLocked(id, archive, originals, verify))
  }

  /** 产品启用一次提交导入清单、试点视图和候选。失败后旧档仍可编辑再启用。 */
  activatePreparedPilot(prepared: PreparedLegacyArchive, archive: string, originals: string | null, verify?: PilotToolVerifier): ConversationPilotRead {
    const { manifest, events } = prepared
    const id = manifest.conversationId
    const activationUnavailable = Symbol()
    try {
      return withConversationTransaction(this.db, () => {
        const current = this.readPilot(id)
        if (current.status !== 'legacy') return current
        if (this.importLegacyConversationLocked(manifest, events) === 'conflict') return { status: 'unavailable' }
        const activated = this.activatePilotLocked(id, archive, originals, verify)
        // 归档在准备期间变化时也要回滚新导入的清单，避免占用旧会话 ID。
        if (activated.status !== 'active') throw activationUnavailable
        return activated
      })
    } catch (error) {
      if (error === activationUnavailable) return { status: 'unavailable' }
      throw error
    }
  }

  private activatePilotLocked(id: string, archive: string, originals: string | null, verify?: PilotToolVerifier): ConversationPilotRead {
    const current = this.readPilot(id)
    if (current.status !== 'legacy') return current
    const manifest = this.readLegacyImport(id)
    const source = this.readSnapshot({ conversationId: id, branchId: LEGACY_CHAT_BRANCH_ID })
    const view = parsePilotArchive(id, archive)
    const legacyArchive = manifest && this.readLegacyBackup(manifest.backup.archive)
    const legacyOriginals = manifest?.backup.originals ? this.readLegacyBackup(manifest.backup.originals) : null
    if (!manifest || !source || !view || source.projectId !== manifest.projectId || source.eventWatermark !== manifest.messageCount
      || source.revision !== Number(manifest.messageCount > 0) || !legacyArchive?.equals(Buffer.from(archive, 'utf8'))
      || (originals === null ? manifest.backup.originals !== null : !legacyOriginals?.equals(Buffer.from(originals, 'utf8')))) {
      return { status: 'unavailable' }
    }
    const { view: normalized, pendingFacts } = legacyPilotView(view, archive, originals, manifest)
    const tools = this.preparePilotTools(id, [normalized.archive, normalized.originals], verify)
    this.rewritePilotLegacyRefs(normalized, id, tools)
    const archiveRef = this.storeBlob(Buffer.from(normalized.archive, 'utf8'))
    const originalsRef = normalized.originals !== null ? this.storePilotOriginals(normalized.originals) : null
    this.db.prepare('INSERT INTO conversation_pilots VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(id, source.branchId, JSON.stringify(archiveRef), originalsRef, view.title, view.updatedAt)
    this.savePilotToolRefs(id, tools.refs)
    this.enqueueExperienceScan(source)
    for (const candidate of pendingFacts) {
      const bytes = this.readBlob(candidate.original)
      // 清单引用校验完整 SHA-256，再与生成候选时记录的旧档指纹对照。
      if (bytes && computePrefixFingerprint(bytes.toString('utf8')) === candidate.originalHash) {
        this.enqueueExperience(source, candidate.checkpointId, candidate.facts)
      }
    }
    return { status: 'active', source, ...normalized, activated: true }
  }

  /** 候选和对应的会话版本由同一事务提交，供后续经验处理消费。 */
  private enqueueExperience(source: ChatBranchSnapshot, checkpointId: string, facts: readonly string[]): void {
    if (facts.length > 0) this.db.prepare('INSERT INTO conversation_experience_outbox VALUES (?, ?, ?, ?, ?)')
      .run(source.conversationId, checkpointId, source.projectId, source.revision, JSON.stringify([...new Set(facts)]))
  }

  /** 会话提交与投递水位同事务。覆盖待投递旧水位，由最终原文重算证据和撤回。 */
  private enqueueExperienceScan(source: ChatBranchSnapshot): void {
    this.db.prepare(`INSERT INTO conversation_experience_scans VALUES (?,?,?,?,1)
      ON CONFLICT(conversation_id) DO UPDATE SET source_revision=excluded.source_revision,
        project_pending=excluded.project_pending,profile_pending=1`)
      .run(source.conversationId, source.projectId, source.revision, Number(source.projectId !== null))
  }

  pendingExperienceScans(scope: ExperienceScope, projectId?: string, limit = 32): ExperienceScan[] {
    const params = scope === 'project' ? [projectId ?? '', limit] : [limit]
    const sql = scope === 'project'
      ? 'SELECT conversation_id,project_id,source_revision FROM conversation_experience_scans WHERE project_pending=1 AND project_id=? ORDER BY conversation_id LIMIT ?'
      : 'SELECT conversation_id,project_id,source_revision FROM conversation_experience_scans WHERE profile_pending=1 ORDER BY conversation_id LIMIT ?'
    return this.db.prepare(sql).all(...params).map(row => ({
      id: String(row.conversation_id), projectId: row.project_id === null ? null : String(row.project_id), revision: Number(row.source_revision),
    }))
  }

  readExperienceScan(scope: ExperienceScope, id: string): ExperienceScan | null {
    const row = this.db.prepare(`SELECT conversation_id,project_id,source_revision,project_pending,profile_pending
      FROM conversation_experience_scans WHERE conversation_id=?`).get(id)
    if (!row || (scope === 'project' ? row.project_pending : row.profile_pending) !== 1) return null
    return { id, projectId: row.project_id === null ? null : String(row.project_id), revision: Number(row.source_revision) }
  }

  acknowledgeExperience(scope: ExperienceScope, scan: ExperienceScan): void {
    withConversationTransaction(this.db, () => {
      const sql = scope === 'project'
        ? 'UPDATE conversation_experience_scans SET project_pending=0 WHERE conversation_id=? AND source_revision=?'
        : 'UPDATE conversation_experience_scans SET profile_pending=0 WHERE conversation_id=? AND source_revision=?'
      this.db.prepare(sql).run(scan.id, scan.revision)
      this.db.prepare('DELETE FROM conversation_experience_scans WHERE conversation_id=? AND project_pending=0 AND profile_pending=0').run(scan.id)
    })
  }

  /** 快照、事件、操作回执与可选压缩候选由同一个事务发布。 */
  writePilot(request: ConversationPilotWrite, verify?: PilotToolVerifier): ConversationPilotWriteResult {
    if (!request || !isChatBranchSnapshot(request.source) || !hasIdentity(request.operationId)
      || (request.archive !== null && typeof request.archive !== 'string')
      || (request.originals != null && typeof request.originals !== 'string')
      || (request.checkpoint && (!hasIdentity(request.checkpoint.id) || !Number.isSafeInteger(request.checkpoint.batch)
        || request.checkpoint.batch < 1 || typeof request.checkpoint.summary !== 'string'
        || !request.checkpoint.summary.trim() || !Array.isArray(request.checkpoint.facts) || request.checkpoint.facts.some(fact => typeof fact !== 'string')))) {
      return { status: 'invalid' }
    }
    const { source, operationId, archive, originals, checkpoint } = request
    const { conversationId, branchId } = source
    const requestHash = hashText(JSON.stringify([branchId, source.projectId, source.revision, source.eventWatermark, archive,
      originals === undefined ? [] : [originals], checkpoint ? [checkpoint.id, checkpoint.batch, checkpoint.summary, checkpoint.facts] : []]))
    return withConversationTransaction(this.db, () => {
      const previous = this.db.prepare(`SELECT request_hash, result_revision, result_watermark FROM conversation_pilot_operations
        WHERE conversation_id = ? AND operation_id = ?`).get(conversationId, operationId) as AppendRow | undefined
      if (previous) return previous.request_hash === requestHash ? { status: 'saved', source: {
        ...source, revision: previous.result_revision, eventWatermark: previous.result_watermark,
      } } : { status: 'conflict' }
      const row = this.pilotRow(conversationId)
      if (!row || row.deleted || row.branch_id !== branchId || !this.isCurrentSnapshot(source)) return { status: 'conflict' }
      // 普通写入复核当前投影；压缩提交在后面再次生成有序事件的完整清单。
      const current = this.readPilot(conversationId, false)
      if (current.status !== 'active') return { status: 'unavailable' }
      const before = parsePilotArchive(conversationId, current.archive)
      const after = archive === null ? null : parsePilotArchive(conversationId, archive)
      if (!before) return { status: 'unavailable' }
      if ((archive !== null && !after) || (checkpoint && !after)) return { status: 'invalid' }
      const view = { archive: archive ?? current.archive, originals: originals === undefined ? current.originals : originals }
      const verifiedOriginals = checkpoint && after && verifyPilotCheckpoint(before, after, current.originals, view.originals, checkpoint)
      if (checkpoint && !verifiedOriginals) return { status: 'invalid' }
      const tools = this.preparePilotTools(conversationId, [view.archive, view.originals], verify)
      if (verifiedOriginals && !this.checkPilotTools(conversationId, JSON.stringify(verifiedOriginals), tools)) return { status: 'invalid' }
      this.rewritePilotLegacyRefs(view, conversationId, tools)

      const archiveRef = this.storeBlob(Buffer.from(view.archive, 'utf8'))
      const originalsRef = view.originals === current.originals ? row.originals_ref
        : view.originals === null ? null : this.storePilotOriginals(view.originals)
      const eventKey = hashText(operationId)
      const events = pilotArchiveEvents(before, after && (parsePilotArchive(conversationId, view.archive) ?? after), eventKey)
      events.push({ eventId: `pilot:${eventKey}:view`, kind: 'archive-view', role: null,
        createdAtMs: after?.updatedAt ?? before.updatedAt, payload: { kind: 'blob', ref: archiveRef } })

      const manifest = checkpoint && this.manifestForRange(source, 1, source.eventWatermark)
      if (checkpoint && (!manifest || this.checkpointRow(source, checkpoint.id))) return { status: 'conflict' }
      const outcome = this.appendEventsLocked(source, `pilot-write:${eventKey}`, events)
      if (outcome.status !== 'appended') return { status: outcome.status === 'unavailable-blob' ? 'unavailable' : 'conflict' }
      const head = outcome.snapshot
      if (checkpoint && manifest) {
        const prepared = { source, checkpointId: checkpoint.id, firstEventSeq: 1,
          lastEventSeq: source.eventWatermark, sourceManifestHash: manifest }
        const summary = this.storeBlob(Buffer.from(checkpoint.summary, 'utf8'))
        const intent = JSON.stringify({ checkpoint: checkpointIdentity(prepared), summary })
        this.db.prepare('INSERT INTO conversation_checkpoints VALUES (?, ?, ?, ?, ?, ?)')
          .run(conversationId, branchId, checkpoint.id, intent, hashText(intent), head.revision)
        this.db.prepare('INSERT INTO conversation_pilot_checkpoints VALUES (?, ?, ?, ?)')
          .run(conversationId, branchId, checkpoint.id, checkpoint.batch)
        this.setActiveCheckpoint(source, checkpoint.id)
        this.enqueueExperience(source, checkpoint.id, checkpoint.facts)
      }
      if (!checkpoint && (current.recovered || !after || after.data.rollingSummaryInvalidated
        || before.data.rollingSummary !== after.data.rollingSummary)) {
        this.db.prepare('DELETE FROM conversation_active_checkpoints WHERE conversation_id = ? AND branch_id = ?')
          .run(conversationId, branchId)
      }
      this.db.prepare(`UPDATE conversation_pilots SET archive_ref = ?, originals_ref = ?, title = ?, updated_at = ?, deleted = ?
        WHERE conversation_id = ?`).run(JSON.stringify(archiveRef), originalsRef, after?.title ?? before.title,
        after?.updatedAt ?? before.updatedAt, after ? 0 : 1, conversationId)
      this.savePilotToolRefs(conversationId, tools.refs)
      this.db.prepare('INSERT INTO conversation_pilot_operations VALUES (?, ?, ?, ?, ?)')
        .run(conversationId, operationId, requestHash, head.revision, head.eventWatermark)
      this.enqueueExperienceScan(head)
      return { status: 'saved', source: head }
    })
  }

  pilotProjectId(id: string): string | null | undefined {
    const row = this.db.prepare(`SELECT c.project_id FROM conversation_pilots p JOIN conversations c USING (conversation_id)
      WHERE p.conversation_id = ? AND p.deleted = 0`).get(id) as { project_id: string | null } | undefined
    return row?.project_id
  }

  /** 二次核对账本授权和内容哈希，再将已核验结果交给当前会话。 */
  readPilotToolResult(id: string, projectId: string | null, sourceHash: string): Buffer | null | undefined {
    if (!isAgentResultSourceHash(sourceHash)) return null
    const row = this.db.prepare(`SELECT p.deleted, c.project_id, t.source_hash, t.blob_ref
      FROM conversation_pilots p JOIN conversations c USING (conversation_id)
      LEFT JOIN conversation_pilot_tool_refs t ON t.conversation_id = p.conversation_id AND t.source_hash = ?
      WHERE p.conversation_id = ?`).get(sourceHash, id) as
      { deleted: number; project_id: string | null; source_hash: string | null; blob_ref: string | null } | undefined
    if (!row || row.deleted || row.project_id !== projectId) return null
    if (!row.source_hash) return undefined
    return row.blob_ref ? this.readPilotBytes(row.blob_ref, sourceHash) : null
  }

  private preparePilotTools(id: string, values: Array<string | null>, verify?: PilotToolVerifier) {
    const refs = new Map<string, string | null>()
    const legacyPaths = new Set<string>()
    const existing = this.db.prepare('SELECT source_hash, blob_ref FROM conversation_pilot_tool_refs WHERE conversation_id = ?')
      .all(id) as { source_hash: string; blob_ref: string | null }[]
    const prior = new Map(existing.map(row => [row.source_hash, row.blob_ref]))
    for (const raw of values) {
      if (raw === null) continue
      for (const ref of collectPilotToolReferences(raw)) {
        const hash = getAgentResultHash(ref.uri)
        if (!hash || ref.conversationId !== id || refs.has(hash)) continue
        const stored = prior.get(hash)
        if (stored) refs.set(hash, stored)
        else {
          const bytes = verify?.(ref)
          refs.set(hash, bytes && createHash('sha256').update(bytes).digest('hex') === hash ? JSON.stringify(this.storeBlob(bytes)) : null)
        }
      }
      for (const ref of collectPilotLegacyToolReferences(raw)) {
        if (ref.conversationId !== id) continue
        const bytes = verify?.(ref)
        if (bytes && createHash('sha256').update(bytes).digest('hex') === ref.sourceHash) {
          refs.set(ref.sourceHash, JSON.stringify(this.storeBlob(bytes)))
          legacyPaths.add(ref.path)
        } else if (!refs.has(ref.sourceHash)) refs.set(ref.sourceHash, null)
      }
    }
    return { refs, legacyPaths }
  }

  private checkPilotTools(id: string, raw: string, tools: ReturnType<ConversationRepository['preparePilotTools']>): boolean {
    const verified = (hash: string | undefined) => {
      const ref = hash && tools.refs.get(hash)
      return !!ref && !!this.readPilotBytes(ref, hash)
    }
    return collectPilotToolReferences(raw).every(ref => ref.conversationId === id && verified(getAgentResultHash(ref.uri)))
      && collectPilotLegacyToolReferences(raw).every(ref => ref.conversationId === id && tools.legacyPaths.has(ref.path) && verified(ref.sourceHash))
  }

  private rewritePilotLegacyRefs(view: { archive: string; originals: string | null }, id: string,
    tools: ReturnType<ConversationRepository['preparePilotTools']>): void {
    if (tools.legacyPaths.size === 0) return
    const prior = { ...view }
    const verified = new Set([...tools.refs].filter(([, ref]) => !!ref).map(([hash]) => hash))
    view.archive = rewritePilotToolReferences(view.archive, id, id, verified, tools.legacyPaths)
    if (view.originals) view.originals = rewritePilotToolReferences(view.originals, id, id, verified, tools.legacyPaths)
    view.archive = rehashPilotOriginals(id, prior, view)
  }

  private savePilotToolRefs(id: string, refs: ReadonlyMap<string, string | null>): void {
    const insert = this.db.prepare(`INSERT INTO conversation_pilot_tool_refs VALUES (?, ?, ?)
      ON CONFLICT (conversation_id, source_hash) DO UPDATE SET blob_ref = COALESCE(excluded.blob_ref, blob_ref)`)
    for (const [hash, ref] of refs) insert.run(id, hash, ref)
  }

  /** 分叉重放仅接受相同来源水位及参数，子会话不继承分叉点之后的引用权限。 */
  forkPilot(request: ConversationPilotFork): ConversationPilotRead {
    if (!request || !isChatBranchSnapshot(request.source) || !isAgentResultConversationId(request.childId)
      || !hasIdentity(request.operationId) || typeof request.title !== 'string'
      || (request.through !== null && !isEventSequence(request.through))) return { status: 'unavailable' }
    const { childId, source } = request
    const requestHash = hashText(JSON.stringify([source.conversationId, source.branchId, source.projectId, source.revision,
      source.eventWatermark, request.operationId, request.title, request.through]))
    return withConversationTransaction(this.db, () => {
      const previous = this.db.prepare(`SELECT request_hash, archive_ref, originals_ref, result_revision, result_watermark
        FROM conversation_pilot_forks WHERE conversation_id = ?`).get(childId) as
        (AppendRow & { archive_ref: string; originals_ref: string | null }) | undefined
      if (previous) {
        if (previous.request_hash !== requestHash) return { status: 'unavailable' }
        const archive = this.readPilotBlob(previous.archive_ref)
        const originals = previous.originals_ref ? this.readPilotOriginals(previous.originals_ref) : null
        if (archive === null || (previous.originals_ref && originals === null)) return { status: 'unavailable' }
        return { status: 'active', archive, originals, source: { ...source, conversationId: childId, branchId: LEGACY_CHAT_BRANCH_ID,
          revision: previous.result_revision, eventWatermark: previous.result_watermark } }
      }
      if (!this.isCurrentSnapshot(source) || this.db.prepare('SELECT 1 FROM conversations WHERE conversation_id = ?').get(childId)) {
        return { status: 'unavailable' }
      }
      const current = this.readPilot(source.conversationId)
      if (current.status !== 'active' || current.source.branchId !== source.branchId) return { status: 'unavailable' }
      const parent = parsePilotArchive(source.conversationId, current.archive)
      const view = parent && pilotForkView(parent, current.originals, request)
      if (!view) return { status: 'unavailable' }
      const refs = new Map<string, string | null>()
      for (const raw of [view.archive, view.originals]) if (raw) for (const ref of collectPilotToolReferences(raw)) {
        const hash = getAgentResultHash(ref.uri)
        if (!hash || ref.conversationId !== source.conversationId || refs.has(hash)) continue
        const bytes = this.readPilotToolResult(source.conversationId, source.projectId, hash)
        if (bytes) refs.set(hash, JSON.stringify(this.storeBlob(bytes)))
      }
      const verified = new Set(refs.keys())
      const prior = { ...view }
      view.archive = rewritePilotToolReferences(view.archive, source.conversationId, childId, verified)
      if (view.originals) view.originals = rewritePilotToolReferences(view.originals, source.conversationId, childId, verified)
      view.archive = rehashPilotOriginals(childId, prior, view)
      const payload = parsePilotArchive(childId, view.archive)
      if (!payload) return { status: 'unavailable' }
      const child = this.createRootChat({ conversationId: childId, branchId: LEGACY_CHAT_BRANCH_ID, projectId: source.projectId })
      const archiveRef = this.storeBlob(Buffer.from(view.archive))
      // 分叉没有改动原文时复用已核验的引用。合并文件损坏时，子会话也能从独立批次读取。
      const originalsRef = view.originals === current.originals ? this.pilotRow(source.conversationId)?.originals_ref ?? null
        : view.originals === null ? null : this.storePilotOriginals(view.originals)
      const events = pilotArchiveEvents({ ...payload, messages: [] }, payload, requestHash)
      events.push({ eventId: `pilot:${requestHash}:view`, kind: 'archive-view', role: null,
        createdAtMs: payload.updatedAt, payload: { kind: 'blob', ref: archiveRef } })
      const outcome = this.appendEventsLocked(child, request.operationId, events)
      if (outcome.status !== 'appended') throw new Error('会话分叉事件写入失败')
      this.db.prepare('INSERT INTO conversation_pilots VALUES (?, ?, ?, ?, ?, ?, 0)')
        .run(childId, child.branchId, JSON.stringify(archiveRef), originalsRef, payload.title, payload.updatedAt)
      this.db.prepare('INSERT INTO conversation_pilot_forks VALUES (?, ?, ?, ?, ?, ?, ?)').run(childId, source.conversationId,
        requestHash, JSON.stringify(archiveRef), originalsRef, outcome.snapshot.revision, outcome.snapshot.eventWatermark)
      this.savePilotToolRefs(childId, refs)
      return { status: 'active', source: outcome.snapshot, ...view }
    })
  }

  appendEvents(source: ChatBranchSnapshot, operationId: string,
    events: readonly ConversationEventInput[]): ConversationAppendResult {
    return withConversationTransaction(this.db, () => this.appendEventsLocked(source, operationId, events))
  }

  storeLegacyBackup(bytes: Uint8Array): ConversationBlobRef {
    return this.migrationBackups.store(bytes)
  }

  readLegacyBackup(ref: ConversationBlobRef): Buffer | null {
    return this.migrationBackups.read(ref)
  }

  readLegacyImport(conversationId: string): LegacyArchiveManifest | null {
    const row = this.legacyImportRow(conversationId)
    if (!row || hashText(row.manifest_json) !== row.manifest_hash) return null
    try {
      const manifest = JSON.parse(row.manifest_json) as LegacyArchiveManifest
      return manifest?.version === 1 && manifest.conversationId === conversationId ? manifest : null
    } catch {
      return null
    }
  }

  importLegacyConversation(manifest: LegacyArchiveManifest, events: readonly ConversationEventInput[]):
    'imported' | 'already-imported' | 'conflict' {
    return withConversationTransaction(this.db, () => this.importLegacyConversationLocked(manifest, events))
  }

  private importLegacyConversationLocked(manifest: LegacyArchiveManifest, events: readonly ConversationEventInput[]):
    'imported' | 'already-imported' | 'conflict' {
    const branch = { conversationId: manifest.conversationId, branchId: LEGACY_CHAT_BRANCH_ID, projectId: manifest.projectId }
    if (!validBranch(branch) || manifest.version !== 1 || manifest.messageCount !== events.length) return 'conflict'
    const payloads: string[] = []
    for (const event of events) {
      if (event.kind !== 'message' || event.payload.kind !== 'inline') return 'conflict'
      payloads.push(event.payload.text)
    }
    if (hashLegacyMessagePayloads(payloads) !== manifest.messagesSha256) return 'conflict'
    const json = JSON.stringify(manifest)
    const digest = hashText(json)
    // 导入事务只引用已经发布并校验的备份及分卷。
    const { archive, originals } = manifest.backup
    if (!this.migrationBackups.read(archive) || (originals && !this.migrationBackups.read(originals))) {
      throw new Error('Legacy archive backup is unavailable')
    }
    const records = [
      ...manifest.batches.flatMap(batch => batch.original ? [batch.original] : []),
      ...manifest.rewound.map(entry => entry.record),
      ...manifest.subSessions.map(entry => entry.record),
    ]
    if (records.some(ref => !this.blobs.read(ref))) throw new Error('Legacy archive record is unavailable')

    const previous = this.legacyImportRow(branch.conversationId)
    if (previous) return previous.manifest_hash === digest && previous.manifest_json === json ? 'already-imported' : 'conflict'
    if (this.db.prepare('SELECT 1 FROM conversations WHERE conversation_id = ?').get(branch.conversationId)) return 'conflict'
    const source = this.createRootChat(branch)
    if (events.length && this.appendEventsLocked(source, 'legacy-import-v1', events).status !== 'appended') {
      throw new Error('Legacy archive events could not be appended')
    }
    // 根会话、消息与完成回执同批提交，崩溃后可以从最后成功的会话继续。
    this.db.prepare(`
      INSERT INTO legacy_conversation_imports (conversation_id, branch_id, manifest_json, manifest_hash)
      VALUES (?, ?, ?, ?)
    `).run(branch.conversationId, branch.branchId, json, digest)
    return 'imported'
  }

  private legacyImportRow(conversationId: string): LegacyImportRow | undefined {
    return this.db.prepare('SELECT manifest_json, manifest_hash FROM legacy_conversation_imports WHERE conversation_id = ?')
      .get(conversationId) as LegacyImportRow | undefined
  }

  private createRootChat(branch: NewChatBranch): ChatBranchSnapshot {
    this.db.prepare('INSERT INTO conversations (conversation_id, project_id, revision) VALUES (?, ?, 0)')
      .run(branch.conversationId, branch.projectId)
    this.db.prepare('INSERT INTO conversation_branches (conversation_id, branch_id, event_watermark) VALUES (?, ?, 0)')
      .run(branch.conversationId, branch.branchId)
    return toSnapshot(branch, { project_id: branch.projectId, revision: 0, event_watermark: 0 })
  }

  private appendEventsLocked(source: ChatBranchSnapshot, operationId: string,
    events: readonly ConversationEventInput[]): ConversationAppendResult {
    if (!isChatBranchSnapshot(source) || !hasIdentity(operationId) || events.length === 0) return { status: 'invalid-event' }
    const encoded: Array<{ event: ConversationEventInput; json: string; hash: string }> = []
    const eventIds = new Set<string>()
    for (const event of events) {
      const json = encodeEvent(event)
      if (!json || eventIds.has(event.eventId)) return { status: 'invalid-event' }
      encoded.push({ event, json, hash: hashText(json) })
      eventIds.add(event.eventId)
    }
    const { conversationId, branchId, revision, eventWatermark, projectId } = source
    const requestHash = hashText(JSON.stringify([projectId, revision, eventWatermark, encoded.map(event => event.hash)]))
    const live = this.readSnapshot(source)
    if (!live || live.projectId !== projectId) return { status: 'conflict' }
    const previous = this.db.prepare(`
      SELECT request_hash, result_revision, result_watermark FROM conversation_append_operations
      WHERE conversation_id = ? AND branch_id = ? AND operation_id = ?
    `).get(conversationId, branchId, operationId) as AppendRow | undefined
    // 先查已完成回执，避免网络重试被后续的正常版本推进误判为冲突。
    if (previous) {
      return previous.request_hash === requestHash
        ? { status: 'already-appended', snapshot: toSnapshot(source, {
          project_id: projectId, revision: previous.result_revision, event_watermark: previous.result_watermark,
        }) }
        : { status: 'conflict' }
    }
    if (live.revision !== revision || live.eventWatermark !== eventWatermark) return { status: 'conflict' }
    const resultRevision = revision + 1
    const resultWatermark = eventWatermark + encoded.length
    if (!isEventSequence(resultRevision) || !isEventSequence(resultWatermark)) return { status: 'invalid-event' }

    const exists = this.db.prepare('SELECT 1 FROM conversation_events WHERE conversation_id = ? AND branch_id = ? AND event_id = ?')
    for (const { event } of encoded) {
      if (exists.get(conversationId, branchId, event.eventId)) return { status: 'conflict' }
      if (event.payload.kind === 'blob' && !this.blobs.read(event.payload.ref)) return { status: 'unavailable-blob' }
    }
    const insert = this.db.prepare(`
      INSERT INTO conversation_events (conversation_id, branch_id, seq, event_id, event_json, event_hash)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    encoded.forEach(({ event, json, hash }, index) =>
      insert.run(conversationId, branchId, eventWatermark + index + 1, event.eventId, json, hash))
    // 事件、水位、写入版本和回执属于同一事务。其他连接只能看到整个新版本。
    this.db.prepare('UPDATE conversation_branches SET event_watermark = ? WHERE conversation_id = ? AND branch_id = ?')
      .run(resultWatermark, conversationId, branchId)
    this.db.prepare('UPDATE conversations SET revision = ? WHERE conversation_id = ?').run(resultRevision, conversationId)
    this.db.prepare(`
      INSERT INTO conversation_append_operations VALUES (?, ?, ?, ?, ?, ?)
    `).run(conversationId, branchId, operationId, requestHash, resultRevision, resultWatermark)
    return { status: 'appended', snapshot: toSnapshot(source, {
      project_id: projectId, revision: resultRevision, event_watermark: resultWatermark,
    }) }
  }

  /** 历史读取沿用调用方的水位，并核验连续事件和序列化内容。 */
  readEvents(source: ChatBranchSnapshot, first = 1, last = source.eventWatermark): ConversationEvent[] | null {
    if (!isChatBranchSnapshot(source) || !isEventSequence(first) || first === 0
        || !isEventSequence(last) || last > source.eventWatermark) return null
    const head = this.readSnapshot(source)
    if (!head || head.projectId !== source.projectId || head.revision < source.revision
        || head.eventWatermark < source.eventWatermark) return null
    if (last < first) return first === 1 && last === 0 ? [] : null

    const rows = this.db.prepare(`
      SELECT seq, event_id, event_json, event_hash FROM conversation_events
      WHERE conversation_id = ? AND branch_id = ? AND seq BETWEEN ? AND ?
      ORDER BY seq
    `).all(source.conversationId, source.branchId, first, last) as EventRow[]
    if (rows.length !== last - first + 1) return null

    const events: ConversationEvent[] = []
    for (const row of rows) {
      if (row.seq !== first + events.length || hashText(row.event_json) !== row.event_hash) return null
      let event: ConversationEventInput
      try {
        event = JSON.parse(row.event_json) as ConversationEventInput
      } catch {
        return null
      }
      if (!encodeEvent(event) || event.eventId !== row.event_id) return null
      events.push({ ...event, seq: row.seq })
    }
    return events
  }

  /** 原文清单绑定会话、分支和有序事件，引用的分卷需要逐个通过校验。 */
  manifestForRange(source: ChatBranchSnapshot, first: number, last: number): string | null {
    const events = this.readEvents(source, first, last)
    if (!events?.length) return null
    const manifest: Array<[number, string]> = []
    for (const event of events) {
      if (event.payload.kind === 'blob' && !this.blobs.read(event.payload.ref)) return null
      manifest.push([event.seq, hashText(encodeEvent(event)!)])
    }
    return hashText(JSON.stringify([source.projectId, source.conversationId, source.branchId, manifest]))
  }

  stageCheckpoint(checkpoint: PreparedChatCheckpoint, summary: ConversationBlobRef): CheckpointStageResult {
    if (!isPreparedChatCheckpoint(checkpoint)) return { status: 'invalid-source' }
    if (!isConversationBlobRef(summary) || !summary.bytes) return { status: 'unavailable-blob' }
    const { source, checkpointId, firstEventSeq, lastEventSeq, sourceManifestHash } = checkpoint
    const payload = JSON.stringify({
      checkpoint: checkpointIdentity(checkpoint), summary: { sha256: summary.sha256, bytes: summary.bytes },
    })
    const intentHash = hashText(payload)
    return withConversationTransaction(this.db, () => {
      const row = this.checkpointRow(source, checkpointId)
      if (row) {
        return row.intent_hash === intentHash && row.intent_json === payload
          ? { status: 'already-staged' } : { status: 'conflict' }
      }
      if (!this.isCurrentSnapshot(source)) return { status: 'conflict' }
      if (!this.blobs.read(summary)) return { status: 'unavailable-blob' }
      if (this.manifestForRange(source, firstEventSeq, lastEventSeq) !== sourceManifestHash) return { status: 'conflict' }
      this.db.prepare(`
        INSERT INTO conversation_checkpoints (conversation_id, branch_id, checkpoint_id, intent_json, intent_hash)
        VALUES (?, ?, ?, ?, ?)
      `).run(source.conversationId, source.branchId, checkpointId, payload, intentHash)
      return { status: 'staged' }
    })
  }

  async commitCheckpoint(checkpoint: PreparedChatCheckpoint): Promise<ConversationCheckpointResult> {
    if (!isPreparedChatCheckpoint(checkpoint)) return { status: 'conflict' }
    const { source, checkpointId, firstEventSeq, lastEventSeq, sourceManifestHash } = checkpoint
    const { conversationId, branchId } = source
    return withConversationTransaction(this.db, () => {
      const row = this.checkpointRow(source, checkpointId)
      const intent = row && readCheckpointIntent(row)
      if (!intent || JSON.stringify(checkpointIdentity(intent.checkpoint)) !== JSON.stringify(checkpointIdentity(checkpoint))) {
        return { status: 'conflict' }
      }
      if (row.committed_revision !== null) return { status: 'already-committed', checkpointId }
      const revision = source.revision + 1
      if (!isEventSequence(revision) || !this.isCurrentSnapshot(source) || !this.blobs.read(intent.summary)
          || this.manifestForRange(source, firstEventSeq, lastEventSeq) !== sourceManifestHash) return { status: 'conflict' }

      // 提交回执、活动指针和会话版本一起变更，原始事件不做裁剪。
      this.db.prepare(`
        UPDATE conversation_checkpoints SET committed_revision = ?
        WHERE conversation_id = ? AND branch_id = ? AND checkpoint_id = ?
      `).run(revision, conversationId, branchId, checkpointId)
      this.setActiveCheckpoint(source, checkpointId)
      this.db.prepare('UPDATE conversations SET revision = ? WHERE conversation_id = ?').run(revision, conversationId)
      return { status: 'committed', checkpointId }
    })
  }

  private setActiveCheckpoint(source: ChatBranchKey, checkpointId: string): void {
    this.db.prepare(`
      INSERT INTO conversation_active_checkpoints (conversation_id, branch_id, checkpoint_id)
      VALUES (?, ?, ?)
      ON CONFLICT (conversation_id, branch_id) DO UPDATE SET checkpoint_id = excluded.checkpoint_id
    `).run(source.conversationId, source.branchId, checkpointId)
  }

  readActiveCheckpoint(snapshot: ChatBranchSnapshot): ActiveCheckpoint | null {
    if (!isChatBranchSnapshot(snapshot) || !this.isCurrentSnapshot(snapshot)) return null
    const row = this.db.prepare(`
      SELECT c.intent_json, c.intent_hash, c.committed_revision
      FROM conversation_active_checkpoints a
      JOIN conversation_checkpoints c USING (conversation_id, branch_id, checkpoint_id)
      WHERE a.conversation_id = ? AND a.branch_id = ?
    `).get(snapshot.conversationId, snapshot.branchId) as CheckpointRow | undefined
    if (!row || row.committed_revision === null || row.committed_revision > snapshot.revision) return null
    const intent = readCheckpointIntent(row)
    if (!intent || !this.blobs.read(intent.summary)) return null
    const { source, firstEventSeq, lastEventSeq, sourceManifestHash } = intent.checkpoint
    if (source.projectId !== snapshot.projectId || source.conversationId !== snapshot.conversationId
        || source.branchId !== snapshot.branchId
        || this.manifestForRange(source, firstEventSeq, lastEventSeq) !== sourceManifestHash) return null
    return { ...intent, committedRevision: row.committed_revision }
  }

  private isCurrentSnapshot(source: ChatBranchSnapshot): boolean {
    const live = this.readSnapshot(source)
    return !!live && live.projectId === source.projectId
      && live.revision === source.revision && live.eventWatermark === source.eventWatermark
  }

  private checkpointRow(source: ChatBranchKey, checkpointId: string): CheckpointRow | undefined {
    return this.db.prepare(`
      SELECT intent_json, intent_hash, committed_revision FROM conversation_checkpoints
      WHERE conversation_id = ? AND branch_id = ? AND checkpoint_id = ?
    `).get(source.conversationId, source.branchId, checkpointId) as CheckpointRow | undefined
  }
}

/** 路径由主进程选择，打开失败时释放连接，由调用方保留旧归档路径。 */
export function openConversationRepository(directory: string): ConversationRepository {
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, 'sessions.db'))
  try {
    migrateConversationSchema(db)
    return new ConversationRepository(db, new ConversationBlobStore(join(directory, 'blobs')),
      new ConversationBlobStore(join(directory, 'migration-backups')))
  } catch (error) {
    db.close()
    throw error
  }
}
