import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  hasIdentity, isEventSequence,
  type ChatBranchKey, type ChatBranchSnapshot, type ConversationAppendResult, type ConversationBlobRef,
  type ConversationEvent, type ConversationEventInput, type NewChatBranch,
} from '../../src/core'
import { ConversationBlobStore, isConversationBlobRef } from './blob-store'
import { migrateConversationSchema, withConversationTransaction } from './schema'

type HeadRow = { project_id: string | null; revision: number; event_watermark: number }
type AppendRow = { request_hash: string; result_revision: number; result_watermark: number }
type EventRow = { seq: number; event_id: string; event_json: string; event_hash: string }

const hashText = (text: string) => createHash('sha256').update(text).digest('hex')
const eventKinds = ['message', 'message-edited', 'message-deleted', 'tool-receipt']
const roles = ['system', 'user', 'assistant', 'tool']

function validBranch(branch: NewChatBranch): boolean {
  return hasIdentity(branch.conversationId) && hasIdentity(branch.branchId)
    && (branch.projectId === null || hasIdentity(branch.projectId))
}

function validSnapshot(source: ChatBranchSnapshot): boolean {
  return source.kind === 'chat' && validBranch(source) && isEventSequence(source.revision) && isEventSequence(source.eventWatermark)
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

export class ConversationRepository {
  private closed = false

  constructor(private readonly db: DatabaseSync, private readonly blobs: ConversationBlobStore) {}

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
      this.db.prepare('INSERT INTO conversations (conversation_id, project_id, revision) VALUES (?, ?, 0)')
        .run(branch.conversationId, branch.projectId)
      this.db.prepare('INSERT INTO conversation_branches (conversation_id, branch_id, event_watermark) VALUES (?, ?, 0)')
        .run(branch.conversationId, branch.branchId)
      return toSnapshot(branch, { project_id: branch.projectId, revision: 0, event_watermark: 0 })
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
    if (!validSnapshot(source) || !hasIdentity(operationId) || events.length === 0) return { status: 'invalid-event' }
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
    return withConversationTransaction(this.db, () => {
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
    })
  }

  /** 历史读取沿用调用方的水位，并核验连续事件和序列化内容。 */
  readEvents(source: ChatBranchSnapshot, first = 1, last = source.eventWatermark): ConversationEvent[] | null {
    if (!validSnapshot(source) || !isEventSequence(first) || first === 0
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
}

/** 路径由主进程选择，打开失败时释放连接，由调用方保留旧归档路径。 */
export function openConversationRepository(directory: string): ConversationRepository {
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, 'sessions.db'))
  try {
    migrateConversationSchema(db)
    return new ConversationRepository(db, new ConversationBlobStore(join(directory, 'blobs')))
  } catch (error) {
    db.close()
    throw error
  }
}
