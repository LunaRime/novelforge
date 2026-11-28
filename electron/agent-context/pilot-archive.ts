import { createHash } from 'node:crypto'
import type { ConversationBlobRef, ConversationEventInput } from '../../src/core'
import { computePrefixFingerprint } from '../../src/shared/agent-record-fingerprint'
import { normalizeLegacyCompactionFacts, type ConversationPilotFork } from '../../src/shared/conversation-pilot'
import type { LegacyArchiveManifest } from './legacy-archive-types'

type ArchiveMessage = Record<string, unknown> & { id: string; role: 'user' | 'assistant' | 'system'; content: string }
interface ArchiveView { title: string; updatedAt: number; messages: ArchiveMessage[]; data: Record<string, unknown> }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parsePilotArchive(conversationId: string, raw: string): ArchiveView | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (!record(value) || value.id !== conversationId || typeof value.title !== 'string') return null
    const messages = value.messages ?? []
    if (!Array.isArray(messages) || messages.some(message => !record(message) || typeof message.id !== 'string'
      || typeof message.content !== 'string' || !['user', 'assistant', 'system'].includes(String(message.role)))) return null
    const updatedAt = typeof value.updatedAt === 'number' && Number.isSafeInteger(value.updatedAt) && value.updatedAt >= 0
      ? value.updatedAt : 0
    return { title: value.title, updatedAt, messages: messages as ArchiveMessage[], data: value }
  } catch { return null }
}

function parseOriginals(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return record(value) && value.version === 1 && record(value.batches) ? value.batches : null
  } catch { return null }
}

/** 旧档逐字节保留，运行投影标记缺失原文，并将归属可确认的候选交给启用事务。 */
export function legacyPilotView(view: ArchiveView, archive: string, originals: string | null, manifest: LegacyArchiveManifest) {
  const pendingFacts: Array<{ checkpointId: string; original: ConversationBlobRef; originalHash: string; facts: string[] }> = []
  const sources = new Map(manifest.batches.map(batch => [batch.batch, batch]))
  let changed = false
  if (Array.isArray(view.data.compressed)) {
    const compressed = view.data.compressed.map((batch: unknown) => {
      if (!record(batch) || typeof batch.batch !== 'number') return batch
      const source = sources.get(batch.batch)
      if (!source || (source.original && !('pendingExperience' in batch))) return batch
      const { pendingExperience, ...projection } = batch
      changed = true
      if (!source.original) return { ...projection, original: [], recoverable: false }
      const knownScope = manifest.projectId !== null || !view.data.projectPath
      if (knownScope && !batch.invalidated && batch.recoverable !== false && record(pendingExperience)
          && pendingExperience.conversationId === manifest.conversationId && typeof pendingExperience.originalHash === 'string'
          && Array.isArray(pendingExperience.facts)) {
        const facts = normalizeLegacyCompactionFacts(pendingExperience.facts)
        if (facts.length) pendingFacts.push({ checkpointId: source.checkpointId, original: source.original,
          originalHash: pendingExperience.originalHash, facts })
      }
      return projection
    })
    if (changed) archive = JSON.stringify({ ...view.data, compressed })
  }
  return { view: { archive, originals: manifest.originalsStatus === 'invalid' ? null : originals }, pendingFacts }
}

function originalBatch(view: ArchiveView, originals: Record<string, unknown>, number: number): unknown[] | null {
  const batch = Array.isArray(view.data.compressed) ? view.data.compressed.find((item: unknown) => record(item) && item.batch === number) : null
  if (!record(batch) || batch.recoverable === false) return null
  const values = Array.isArray(batch.original) && batch.original.length ? batch.original : originals[String(number)]
  if (!Array.isArray(values) || !values.length || (typeof batch.originalCount === 'number' && batch.originalCount !== values.length)) return null
  const checkpoint = batch.manualCheckpoint
  if (record(checkpoint) && typeof checkpoint.originalHash === 'string'
    && checkpoint.originalHash !== computePrefixFingerprint(JSON.stringify(values))) return null
  return values
}

/** 工具引用换成子会话授权后，用原先已验证的分卷更新兼容恢复指纹。 */
export function rehashPilotOriginals(id: string, before: { archive: string; originals: string | null },
  after: { archive: string; originals: string | null }): string {
  if (before.archive === after.archive && before.originals === after.originals) return after.archive
  const prior = parsePilotArchive(id, before.archive)
  const next = parsePilotArchive(id, after.archive)
  const oldRecords = parseOriginals(before.originals)
  const newRecords = parseOriginals(after.originals)
  if (!prior || !next || !oldRecords || !newRecords || !Array.isArray(next.data.compressed)) return after.archive
  let changed = false
  for (const batch of next.data.compressed) {
    if (!record(batch) || typeof batch.batch !== 'number' || !record(batch.manualCheckpoint)
      || typeof batch.manualCheckpoint.originalHash !== 'string' || !originalBatch(prior, oldRecords, batch.batch)) continue
    const values = Array.isArray(batch.original) && batch.original.length ? batch.original : newRecords[String(batch.batch)]
    if (!Array.isArray(values)) continue
    const hash = computePrefixFingerprint(JSON.stringify(values))
    if (batch.manualCheckpoint.originalHash !== hash) {
      batch.manualCheckpoint.originalHash = hash
      changed = true
    }
  }
  return changed ? JSON.stringify(next.data) : after.archive
}

export function verifyPilotCheckpoint(before: ArchiveView, after: ArchiveView, currentOriginals: string | null, nextOriginals: string | null,
  checkpoint: { batch: number; summary: string }): unknown[] | null {
  const next = parseOriginals(nextOriginals)
  const current = parseOriginals(currentOriginals)
  if (!next || !current || after.data.rollingSummary !== checkpoint.summary || !Array.isArray(after.data.compressed)
    || !after.data.compressed.some((batch: unknown) => record(batch) && batch.batch === checkpoint.batch && batch.summary === checkpoint.summary)) return null
  const originals = originalBatch(after, next, checkpoint.batch)
  if (!originals) return null
  const prior = originalBatch(before, current, checkpoint.batch)
  if (prior) return JSON.stringify(prior) === JSON.stringify(originals)
    && JSON.stringify(before.messages) === JSON.stringify(after.messages) ? originals : null
  // 新批次必须对应提交前的连续原文，其余消息保持原序和内容。
  const first = JSON.stringify(originals[0])
  const serialized = JSON.stringify(originals)
  const verified = before.messages.some((message, index) => JSON.stringify(message) === first
    && JSON.stringify(before.messages.slice(index, index + originals.length)) === serialized
    && JSON.stringify([...before.messages.slice(0, index), ...before.messages.slice(index + originals.length)]) === JSON.stringify(after.messages))
  return verified ? originals : null
}

/** 摘要无效时从完整分卷展开；无法证明原序时交回诊断，不拼接猜测的历史。 */
export function recoverPilotOriginalView(archive: string, originals: string | null, id: string,
  retained?: { batch: number; summary: string }): string | null {
  const view = parsePilotArchive(id, archive)
  const records = parseOriginals(originals)
  if (!view || !records || !Array.isArray(view.data.compressed)) return null
  const keep = retained ? view.data.compressed.findIndex((batch: unknown) =>
    record(batch) && batch.batch === retained.batch && batch.summary === retained.summary) + 1 : 0
  if (retained && !keep) return null
  let messages: unknown[] = [...view.messages]
  for (const batch of view.data.compressed.slice(keep).reverse()) {
    if (!record(batch) || typeof batch.batch !== 'number') return null
    const values = originalBatch(view, records, batch.batch)
    if (!values) return null
    for (const message of values) {
      if (!record(message) || typeof message.id !== 'string' || typeof message.content !== 'string'
        || !['user', 'assistant', 'system'].includes(String(message.role))) return null
    }
    const checkpoint = record(batch.manualCheckpoint) ? batch.manualCheckpoint : null
    const anchor = checkpoint?.nextMessageId
    const anchors = messages.filter(message => record(message) && message.id === anchor)
    const occurrence = checkpoint?.nextMessageOccurrence
    const anchorIndex = typeof occurrence === 'number' && Number.isSafeInteger(occurrence) ? occurrence - 1 : 0
    if (anchor !== undefined && (!anchors[anchorIndex] || (occurrence === undefined && anchors.length !== 1))) return null
    const at = anchor === undefined ? messages.findIndex(message => record(message) && message.role !== 'system') : messages.indexOf(anchors[anchorIndex])
    const offset = at < 0 ? messages.length : at
    messages = [...messages.slice(0, offset), ...values, ...messages.slice(offset)]
  }
  return JSON.stringify({ ...view.data, messages, compressed: view.data.compressed.slice(0, keep),
    rollingSummary: retained?.summary, rollingSummaryInvalidated: undefined })
}

/** 只复制分叉位置以前可达的消息和分卷，回退记录及子任务留在来源会话。 */
export function pilotForkView(parent: ArchiveView, originals: string | null, request: ConversationPilotFork) {
  const records = parseOriginals(originals)
  const cutoff = request.through ?? parent.messages.length - 1
  if (!records || (request.through !== null && !parent.messages[cutoff])) return null
  const messages = parent.messages.slice(0, cutoff + 1).filter(message => message.role !== 'system' && !message.streaming)
  const reached = new Map<string, number>()
  for (const message of messages) reached.set(message.id, (reached.get(message.id) ?? 0) + 1)
  const compressed = (Array.isArray(parent.data.compressed) ? parent.data.compressed : []).filter((batch: unknown) =>
    record(batch) && (request.through === null || !record(batch.manualCheckpoint)
      || (reached.get(String(batch.manualCheckpoint.nextMessageId)) ?? 0) >= Number(batch.manualCheckpoint.nextMessageOccurrence ?? 1)))
  const batches: Record<string, unknown> = {}
  for (const batch of compressed) if (records[String(batch.batch)] !== undefined) batches[String(batch.batch)] = records[String(batch.batch)]
  // 复制整条会话时生成独立消息 ID，并同步重写手动检查点的定位锚点。
  const ids = new Map<string, string>()
  if (request.through === null) for (const message of messages) {
    if (!ids.has(message.id)) ids.set(message.id, createHash('sha256').update(JSON.stringify([request.childId, message.id])).digest('hex').slice(0, 24))
  }
  const last = compressed.at(-1)
  const now = Date.now()
  return {
    archive: JSON.stringify({ ...parent.data, id: request.childId, title: request.title,
      messages: messages.map(message => ids.has(message.id) ? { ...message, id: ids.get(message.id) } : message),
      compressed: compressed.map(batch => {
        const anchor = batch.manualCheckpoint
        return record(anchor) && ids.has(String(anchor.nextMessageId))
          ? { ...batch, manualCheckpoint: { ...anchor, nextMessageId: ids.get(String(anchor.nextMessageId)) } } : batch
      }),
      rollingSummary: compressed.length === (Array.isArray(parent.data.compressed) ? parent.data.compressed.length : 0)
        ? parent.data.rollingSummary : last?.summary,
      parentId: request.source.conversationId, forkMessageId: request.through === null ? undefined : parent.messages[cutoff].id,
      rewound: undefined, subSessions: undefined, pinned: false, archived: false, createdAt: now, updatedAt: now,
    }),
    originals: Object.keys(batches).length ? JSON.stringify({ version: 1, batches }) : null,
  }
}

function indexMessages(messages: ArchiveMessage[]) {
  const counts = new Map<string, number>()
  return new Map(messages.map((message, index) => {
    const occurrence = (counts.get(message.id) ?? 0) + 1
    counts.set(message.id, occurrence)
    return [JSON.stringify([message.id, occurrence]), { message, index, occurrence }]
  }))
}

/** 旧消息 ID 允许重复，事件记下来源位置；视图重排不会覆盖原事件。 */
export function pilotArchiveEvents(before: ArchiveView, after: ArchiveView | null, operationId: string): ConversationEventInput[] {
  const previous = indexMessages(before.messages)
  const next = indexMessages(after?.messages ?? [])
  const events: ConversationEventInput[] = []
  const add = (kind: ConversationEventInput['kind'], role: ConversationEventInput['role'], payload: unknown) => events.push({
    eventId: `pilot:${operationId}:${events.length + 1}`, kind, role, createdAtMs: after?.updatedAt ?? before.updatedAt,
    payload: { kind: 'inline', text: JSON.stringify(payload) },
  })
  for (const [key, entry] of previous) {
    if (!next.has(key)) add('message-deleted', entry.message.role, {
      id: entry.message.id, occurrence: entry.occurrence, index: entry.index,
    })
  }
  for (const [key, entry] of next) {
    const old = previous.get(key)
    const { message, index, occurrence } = entry
    if (old?.index === index && JSON.stringify(old.message) === JSON.stringify(message)) continue
    add(old ? 'message-edited' : 'message', message.role, { message, index, occurrence })
    const earlierCalls = new Map((Array.isArray(old?.message.toolCalls) ? old.message.toolCalls : [])
      .filter((call: unknown) => record(call) && typeof call.id === 'string').map(call => [call.id, JSON.stringify(call)]))
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      if (record(call) && typeof call.id === 'string' && (call.status === 'completed' || call.status === 'failed')
        && earlierCalls.get(call.id) !== JSON.stringify(call)) add('tool-receipt', 'tool', { messageId: message.id, occurrence, call })
    }
  }
  return events
}
