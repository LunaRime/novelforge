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
import { LEGACY_CHAT_BRANCH_ID, hashLegacyMessagePayloads, type LegacyArchiveManifest } from './legacy-archive-types'
import { migrateConversationSchema, withConversationTransaction } from './schema'

type HeadRow = { project_id: string | null; revision: number; event_watermark: number }
type AppendRow = { request_hash: string; result_revision: number; result_watermark: number }
type EventRow = { seq: number; event_id: string; event_json: string; event_hash: string }
type CheckpointRow = { intent_json: string; intent_hash: string; committed_revision: number | null }
type CheckpointIntent = { checkpoint: PreparedChatCheckpoint; summary: ConversationBlobRef }
type LegacyImportRow = { manifest_json: string; manifest_hash: string }

type CheckpointStageResult = { status: 'staged' | 'already-staged' | 'invalid-source' | 'unavailable-blob' | 'conflict' }
type ActiveCheckpoint = CheckpointIntent & { committedRevision: number }

const hashText = (text: string) => createHash('sha256').update(text).digest('hex')
const eventKinds = ['message', 'message-edited', 'message-deleted', 'tool-receipt']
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

    return withConversationTransaction(this.db, () => {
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
    })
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
      this.db.prepare(`
        INSERT INTO conversation_active_checkpoints (conversation_id, branch_id, checkpoint_id)
        VALUES (?, ?, ?)
        ON CONFLICT (conversation_id, branch_id) DO UPDATE SET checkpoint_id = excluded.checkpoint_id
      `).run(conversationId, branchId, checkpointId)
      this.db.prepare('UPDATE conversations SET revision = ? WHERE conversation_id = ?').run(revision, conversationId)
      return { status: 'committed', checkpointId }
    })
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
