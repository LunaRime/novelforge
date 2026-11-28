import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { hasIdentity, isEventSequence, type ConversationEventInput } from '../../src/core'
import type { ConversationRepository } from './conversation-repository'
import { hashLegacyMessagePayloads, type LegacyArchiveBackup, type LegacyArchiveManifest, type LegacyCompressedBatch, type PreparedLegacyArchive } from './legacy-archive-types'

const ARCHIVE_ID = /^[A-Za-z0-9_-]+$/
type LegacyRecord = Record<string, unknown>
type LegacyMessage = LegacyRecord & { id: string; content: string; role: 'user' | 'assistant' | 'system' }
type Originals = { status: LegacyArchiveManifest['originalsStatus']; batches: LegacyRecord }
type ProjectResolver = (archivedProjectPath: string) => string | null

export interface LegacyArchiveSource {
  directory: string
  /** 由调用方核验旧路径与作品身份的对应关系。缺少证据时返回 null。 */
  resolveProject?: ProjectResolver
}

type LegacyArchivePreparationFailure =
  | { status: 'invalid-archive' | 'source-changed'; backup: LegacyArchiveBackup }
  | { status: 'not-found' }

export type LegacyArchiveImportResult = LegacyArchivePreparationFailure
  | { status: 'imported' | 'already-imported'; manifest: LegacyArchiveManifest }
  | { status: 'conflict'; backup: LegacyArchiveBackup }

function asRecord(value: unknown): LegacyRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as LegacyRecord : null
}

function parseRecord(bytes: Uint8Array): LegacyRecord | null {
  try {
    return asRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  } catch {
    return null
  }
}

function readOriginals(bytes: Buffer | null): Originals {
  if (!bytes) return { status: 'missing', batches: {} }
  const record = parseRecord(bytes)
  const batches = asRecord(record?.batches)
  return record?.version === 1 && batches
    ? { status: 'valid', batches }
    : { status: 'invalid', batches: {} }
}

function isLegacyMessage(value: unknown): value is LegacyMessage {
  const message = asRecord(value)
  return !!message && hasIdentity(message.id) && typeof message.content === 'string'
    && (message.role === 'user' || message.role === 'assistant' || message.role === 'system')
}

function readMessages(value: unknown): LegacyMessage[] | null {
  return Array.isArray(value) && value.every(isLegacyMessage) ? value : null
}

function optionalRecords(value: unknown): LegacyRecord[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const records: LegacyRecord[] = []
  for (const item of value) {
    const row = asRecord(item)
    if (!row) return null
    records.push(row)
  }
  return records
}

function readSourceFile(file: string): Buffer | null {
  try {
    if (!lstatSync(file).isFile()) throw new Error('Legacy archive source is not a regular file')
    return readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function storeRecord(repo: ConversationRepository, value: unknown) {
  return repo.storeBlob(Buffer.from(JSON.stringify(value), 'utf8'))
}

function migrateBatch(repo: ConversationRepository, batch: LegacyRecord, originals: Originals): LegacyCompressedBatch | null {
  const number = batch.batch
  if (typeof number !== 'number' || !isEventSequence(number) || number === 0 || typeof batch.summary !== 'string') return null
  const info = { batch: number, checkpointId: `legacy:${number}`, summary: batch.summary }
  const unavailable = (reason: NonNullable<LegacyCompressedBatch['reason']>): LegacyCompressedBatch =>
    ({ ...info, source: null, original: null, messageCount: 0, reason })
  const externalRaw = originals.batches[String(number)]
  const inline = readMessages(batch.original)
  const external = readMessages(externalRaw)

  // 两份原文都存在但不同，就保留两份备份并等待处理，避免任选其一。
  if (inline?.length && external?.length && !isDeepStrictEqual(inline, external)) return unavailable('conflicting-original')
  const selected = external?.length ? external : inline
  if (!selected?.length) {
    const invalid = originals.status === 'invalid' || (externalRaw !== undefined && !external)
      || (batch.original !== undefined && !inline)
    return unavailable(invalid ? 'invalid-original' : 'missing-original')
  }
  if (typeof batch.originalCount === 'number' && isEventSequence(batch.originalCount)
      && batch.originalCount !== selected.length) return unavailable('count-mismatch')

  return { ...info, source: external?.length ? 'external' : 'inline', original: storeRecord(repo, selected),
    messageCount: selected.length }
}

function prepareImport(repo: ConversationRepository, id: string, archive: LegacyRecord, originals: Originals,
  backup: LegacyArchiveBackup, resolveProject?: ProjectResolver) {
  if (archive.id !== id || typeof archive.title !== 'string') return null
  const messages = readMessages(archive.messages === undefined ? [] : archive.messages)
  const compressed = optionalRecords(archive.compressed)
  const rewound = optionalRecords(archive.rewound)
  const subSessions = optionalRecords(archive.subSessions)
  if (!messages || !compressed || !rewound || !subSessions) return null

  const resolved = hasIdentity(archive.projectPath) ? resolveProject?.(archive.projectPath) : null
  const payloads = messages.map(message => JSON.stringify(message))
  const manifest: LegacyArchiveManifest = {
    version: 1, conversationId: id, projectId: hasIdentity(resolved) ? resolved : null,
    backup, originalsStatus: originals.status, messageCount: messages.length, messagesSha256: hashLegacyMessagePayloads(payloads),
    batches: [], rewound: [], subSessions: [], unreferencedOriginalBatches: [],
  }
  const batchIds = new Set<number>()
  for (const batch of compressed) {
    const entry = migrateBatch(repo, batch, originals)
    if (!entry || batchIds.has(entry.batch)) return null
    manifest.batches.push(entry)
    batchIds.add(entry.batch)
  }
  // 归档未引用的分卷仍留在逐字节备份中，清单记录这些批号。
  manifest.unreferencedOriginalBatches = Object.keys(originals.batches)
    .filter(key => /^[1-9][0-9]*$/.test(key)).map(Number)
    .filter(value => Number.isSafeInteger(value) && !batchIds.has(value)).sort((a, b) => a - b)

  for (const [index, entry] of rewound.entries()) {
    const history = readMessages(entry.messages)
    if (!hasIdentity(entry.messageId) || !history) return null
    manifest.rewound.push({ id: `legacy-rewind:${index + 1}`, messageId: entry.messageId,
      record: storeRecord(repo, entry), messageCount: history.length })
  }
  for (const entry of subSessions) {
    const history = readMessages(entry.messages)
    if (!hasIdentity(entry.id) || !history) return null
    manifest.subSessions.push({ id: entry.id, record: storeRecord(repo, entry), messageCount: history.length })
  }

  // 保留旧消息的全部载荷和 ID。新事件用顺序定位，旧档里的重复消息 ID 也能逐条保留。
  const events: ConversationEventInput[] = messages.map((message, index) => ({
    eventId: `legacy-message:${index + 1}`,
    kind: 'message', role: message.role,
    createdAtMs: typeof message.createdAt === 'number' && isEventSequence(message.createdAt) ? message.createdAt : 0,
    payload: { kind: 'inline', text: payloads[index] },
  }))
  return { manifest, events }
}

/** 备份并复验旧档；调用方决定是影子导入，还是和启用一起提交。 */
export function prepareLegacyArchive(repo: ConversationRepository, source: LegacyArchiveSource & { id: string }):
  ({ status: 'ready' } & PreparedLegacyArchive) | LegacyArchivePreparationFailure {
  if (!ARCHIVE_ID.test(source.id)) return { status: 'not-found' }
  const archivePath = join(source.directory, `${source.id}.json`)
  const originalsPath = join(source.directory, `${source.id}.originals.json`)
  const archiveBytes = readSourceFile(archivePath)
  if (!archiveBytes) return { status: 'not-found' }
  const originalsBytes = readSourceFile(originalsPath)
  const backup = {
    archive: repo.storeLegacyBackup(archiveBytes),
    originals: originalsBytes ? repo.storeLegacyBackup(originalsBytes) : null,
  }
  const archive = parseRecord(archiveBytes)
  const prepared = archive && prepareImport(repo, source.id, archive, readOriginals(originalsBytes), backup, source.resolveProject)
  if (!prepared) return { status: 'invalid-archive', backup }
  // 两个旧文件分别更新，准备期间发生任何字节变化都放弃这次导入。
  if (!readSourceFile(archivePath)?.equals(archiveBytes)
      || !isDeepStrictEqual(readSourceFile(originalsPath), originalsBytes)) return { status: 'source-changed', backup }

  return { status: 'ready', ...prepared }
}

/** 影子导入一个稳定的旧归档快照，源文件保留供验收和回退。 */
export function importLegacyArchive(repo: ConversationRepository, source: LegacyArchiveSource & { id: string }): LegacyArchiveImportResult {
  const prepared = prepareLegacyArchive(repo, source)
  if (prepared.status !== 'ready') return prepared
  const { manifest, events } = prepared
  const status = repo.importLegacyConversation(manifest, events)
  return status === 'conflict' ? { status, backup: manifest.backup } : { status, manifest }
}

/** 分卷和临时文件不能作为会话入口。每个会话的已提交回执独立保留。 */
export function importLegacyArchives(repo: ConversationRepository, source: LegacyArchiveSource) {
  let ids: string[]
  try {
    ids = readdirSync(source.directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice(0, -5)).filter(id => ARCHIVE_ID.test(id)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return ids.map(id => ({ id, result: importLegacyArchive(repo, { ...source, id }) }))
}
