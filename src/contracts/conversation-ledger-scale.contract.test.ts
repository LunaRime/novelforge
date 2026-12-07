import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationBlobStore } from '../../electron/agent-context/blob-store'
import { importLegacyArchive } from '../../electron/agent-context/archive-migration'
import { ConversationRepository, openConversationRepository } from '../../electron/agent-context/conversation-repository'
import { migrateConversationSchema } from '../../electron/agent-context/schema'
import type { ChatBranchSnapshot, ConversationEventInput, PreparedChatCheckpoint } from '../core'
import { createChatInputMeter, getChatInputLimits, planAutomaticCompaction } from '../services/agent/auto-compaction-budget'
import { AGENT_RESULT_URI_PREFIX } from '../shared/agent-result-reference'
import type { ModelProfile } from '../shared/ipc-channels'

const TEMP_PREFIX = 'nf-ledger-acceptance-'
const rootDirectory = resolve(tmpdir())
const conversation = { conversationId: 'long-conversation', branchId: 'main', projectId: 'project-a' }
const directories: string[] = []
const connections: Array<{ close(): void }> = []

function tempDirectory(): string {
  const dir = mkdtempSync(join(rootDirectory, TEMP_PREFIX))
  directories.push(dir)
  return dir
}

function open(directory: string): ConversationRepository {
  const repo = openConversationRepository(directory)
  connections.push(repo)
  return repo
}

function openSqlite(directory: string): DatabaseSync {
  const db = new DatabaseSync(join(directory, 'sessions.db'))
  connections.push(db)
  return db
}

afterEach(() => {
  for (const connection of connections.splice(0).reverse()) connection.close()
  for (const directory of directories.splice(0)) {
    const absolute = resolve(directory)
    if (dirname(absolute) !== rootDirectory || !basename(absolute).startsWith(TEMP_PREFIX)) {
      throw new Error(`拒绝删除非账本验收目录 ${absolute}`)
    }
    rmSync(absolute, { recursive: true, force: true })
  }
})

function message(sequence: number, content = `第 ${sequence} 条原文，含换行\n和补充字符 🐟`): ConversationEventInput {
  return {
    eventId: `message-${sequence}`, kind: 'message', role: sequence % 2 ? 'user' : 'assistant', createdAtMs: sequence,
    // 两组历史可共享旧消息 ID，独立的账本事件身份仍保留两条原文及其相对位置。
    payload: { kind: 'inline', text: JSON.stringify({ id: `old-message-${sequence % 50_000}`, content }) },
  }
}

function append(repo: ConversationRepository, source: ChatBranchSnapshot, opId: string, events: ConversationEventInput[]) {
  const result = repo.appendEvents(source, opId, events)
  if (result.status !== 'appended') throw new Error(`账本追加 ${opId} 失败 ${result.status}`)
  return result.snapshot
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function sqliteCode(operation: () => unknown): number | undefined {
  try {
    operation()
  } catch (error) {
    return (error as { errcode?: number } | null)?.errcode
  }
  throw new Error('SQLite 写入未触发预期故障')
}

describe('会话账本规模与真实 SQLite 故障', () => {
  // Windows 并行分片要完成 100 次落盘和五次重开，给真实磁盘同步预留时间。
  it('100 轮在大小模型窗口间往返，连续五次提交检查点且保留原文和任务约束', async () => {
    const directory = tempDirectory()
    let repo = open(directory)
    let head = repo.createChat(conversation)!
    const largeModel: ModelProfile = {
      id: 'local-large', name: '本地大窗口', provider: 'custom', protocol: 'openai', modelName: 'fixture-large',
      baseUrl: '', maxTokens: 4096, contextWindow: 131_072, purposes: ['generation'],
    }
    const smallModel = { ...largeModel, id: 'local-small', contextWindow: 8192 }
    const large = getChatInputLimits(largeModel)
    const small = getChatInputLimits(smallModel)
    const task = '只续写当前分支，必须保留灯塔伏笔，不提前揭晓终局对手。'
    const meter = createChatInputMeter(largeModel.protocol, '按当前分支继续。')
    const expected: ConversationEventInput[] = []
    let system = task
    let history = 0

    for (let turn = 1; turn <= 100; turn++) {
      const first = turn * 2 - 1
      const request = `第 ${turn} 轮场景要求。${'保留场景原文\n'.repeat(24)}`
      const response = `第 ${turn} 轮续写。${'维持人物视角 🐟\n'.repeat(24)}`
      const events = [message(first, request), message(first + 1, response)]
      expected.push(...events)
      head = append(repo, head, `turn-${turn}`, events)
      history += meter.historyInput({ role: 'user', content: request })
        + meter.historyInput({ role: 'assistant', content: response })
      if (turn % 20 !== 0) continue

      const required = meter.requiredInput(system)
      expect(planAutomaticCompaction(required, history, large.preferred, large.hard).stage).toBe('normal')
      expect(planAutomaticCompaction(required, history, small.preferred, small.hard).stage).toBe('compact')
      const lastEventSeq = head.eventWatermark
      const checkpoint: PreparedChatCheckpoint = {
        checkpointId: `checkpoint-${turn}`, source: head, firstEventSeq: 1, lastEventSeq,
        sourceManifestHash: repo.manifestForRange(head, 1, lastEventSeq)!,
      }
      // 固定摘要隔离模型输出差异，只核验压缩水位及重开后读取的内容。
      const summary = repo.storeBlob(Buffer.from(`已处理 ${turn} 轮。${task}`))
      expect(repo.stageCheckpoint(checkpoint, summary)).toEqual({ status: 'staged' })
      expect(await repo.commitCheckpoint(checkpoint)).toEqual({ status: 'committed', checkpointId: checkpoint.checkpointId })
      repo.close()
      repo = open(directory)
      head = repo.readSnapshot(conversation)!
      expect(head.eventWatermark).toBe(turn * 2)
      const restored = repo.readActiveCheckpoint(head)
      expect(restored).toEqual({ checkpoint, summary, committedRevision: head.revision })
      system = repo.readBlob(restored!.summary)!.toString('utf8')
      expect(system).toContain(task)
      expect(planAutomaticCompaction(meter.requiredInput(system), 0, small.preferred, small.hard).stage).toBe('normal')
      history = 0
    }

    const actual = repo.readEvents(head)
    expect(actual).toEqual(expected.map((event, index) => ({ ...event, seq: index + 1 })))
    expect(sha256(JSON.stringify(actual?.map(({ payload }) => payload))))
      .toBe(sha256(JSON.stringify(expected.map(({ payload }) => payload))))
  }, 30_000)

  it('10 万条消息和工具回执在检查点提交及重开后可逐条复验', async () => {
    const directory = tempDirectory()
    const repo = open(directory)
    const messageCount = 100_000
    const batchSize = 5000
    const expected = createHash('sha256')
    let head = repo.createChat(conversation)!

    for (let first = 1; first <= messageCount; first += batchSize) {
      const events = Array.from({ length: batchSize }, (_, offset) => message(first + offset))
      for (const [offset, event] of events.entries()) expected.update(`${first + offset} ${JSON.stringify(event)}\n`)
      head = append(repo, head, `append-${first}`, events)
    }
    const receiptBytes = Buffer.from('报告提交回执：工具写入已确认\n原文件哈希从账本分卷核验。')
    const receipt = repo.storeBlob(receiptBytes)
    const receiptEvent: ConversationEventInput = {
      eventId: 'write-receipt', kind: 'tool-receipt', role: 'tool', createdAtMs: messageCount + 1,
      payload: { kind: 'blob', ref: receipt },
    }
    head = append(repo, head, 'append-receipt', [receiptEvent])
    expected.update(`${messageCount + 1} ${JSON.stringify(receiptEvent)}\n`)

    const checkpoint: PreparedChatCheckpoint = {
      checkpointId: 'long-checkpoint', source: head, firstEventSeq: 1, lastEventSeq: messageCount + 1,
      sourceManifestHash: repo.manifestForRange(head, 1, messageCount + 1)!,
    }
    const summaryBytes = Buffer.from('保留写入回执与完整可恢复原文的检查点摘要。')
    const summary = repo.storeBlob(summaryBytes)
    expect(repo.stageCheckpoint(checkpoint, summary)).toEqual({ status: 'staged' })
    expect(await repo.commitCheckpoint(checkpoint)).toEqual({ status: 'committed', checkpointId: checkpoint.checkpointId })
    repo.close()

    const restored = open(directory)
    const restoredHead = restored.readSnapshot(conversation)!
    expect(restoredHead).toEqual({ ...head, revision: head.revision + 1, eventWatermark: messageCount + 1 })
    expect(restored.readActiveCheckpoint(restoredHead)).toEqual({ checkpoint, summary, committedRevision: restoredHead.revision })
    expect(restored.readBlob(summary)).toEqual(summaryBytes)
    expect(restored.readBlob(receipt)).toEqual(receiptBytes)

    // 分页计算完整回读哈希，并独立比较 SQLite 中每条事件的落盘哈希。
    const actual = createHash('sha256')
    for (let first = 1; first <= restoredHead.eventWatermark; first += batchSize) {
      const last = Math.min(first + batchSize - 1, restoredHead.eventWatermark)
      const events = restored.readEvents(restoredHead, first, last)
      if (events?.length !== last - first + 1) throw new Error(`回读缺失 ${first} 至 ${last}`)
      for (const { seq, ...event } of events) actual.update(`${seq} ${JSON.stringify(event)}\n`)
    }
    expect(actual.digest('hex')).toBe(expected.digest('hex'))
    let count = 0
    const rows = openSqlite(directory).prepare(`
      SELECT seq, event_json, event_hash FROM conversation_events
      WHERE conversation_id = ? AND branch_id = ? ORDER BY seq
    `).iterate(conversation.conversationId, conversation.branchId)
    for (const row of rows) {
      count += 1
      if (row.seq !== count || sha256(String(row.event_json)) !== row.event_hash) throw new Error(`落盘事件哈希不符 ${row.seq}`)
    }
    expect(count).toBe(messageCount + 1)
  }, 60_000)

  // Windows CI 并行分片时曾耗时 16.8 秒。给 200 次独立落盘与重读预留调度余量。
  it('200 个会话重开后逐一恢复，复用事件 ID 也不会混入其他会话', () => {
    const directory = tempDirectory()
    const repo = open(directory)
    const cases = Array.from({ length: 200 }, (_, index) => {
      const branch = { conversationId: `chat-${index}`, branchId: 'main', projectId: `project-${index % 4}` }
      const initial = repo.createChat(branch)!
      const receipt = Buffer.from(`会话 ${index} 的独立操作回执`)
      const ref = repo.storeBlob(receipt)
      const events = [message(1, `会话 ${index} 的原文`), {
        eventId: 'same-receipt-id', kind: 'tool-receipt', role: 'tool', createdAtMs: 2,
        payload: { kind: 'blob', ref },
      }] satisfies ConversationEventInput[]
      return { branch, head: append(repo, initial, 'same-operation-id', events), events, receipt, ref }
    })
    repo.close()

    const restored = open(directory)
    expect(openSqlite(directory).prepare('SELECT COUNT(*) AS total FROM conversations').get()).toEqual({ total: 200 })
    for (const { branch, head, events, receipt, ref } of cases) {
      expect(restored.readSnapshot(branch)).toEqual(head)
      expect(restored.readEvents(head)).toEqual(events.map((event, index) => ({ ...event, seq: index + 1 })))
      expect(restored.readEvents({ ...head, projectId: 'different-project' })).toBeNull()
      expect(restored.readBlob(ref)).toEqual(receipt)
    }
  }, 45_000)

  it('试点入口导入 10 万条旧消息，压缩、重生成、分叉及打开后仍可复核原文和工具结果', () => {
    const directory = tempDirectory()
    const legacy = join(directory, 'archive')
    mkdirSync(legacy)
    const id = conversation.conversationId
    const bytes = Buffer.from('可核验工具完成回执。')
    const resultHash = sha256(bytes.toString('utf8'))
    const messages = Array.from({ length: 100_000 }, (_, index) => ({
      id: `legacy-${index % 50_000}`, content: `旧消息 ${index}（中文与换行）\n`, role: index % 2 ? 'assistant' : 'user',
      toolCalls: index === 1 ? [{ id: 'completed-tool', status: 'completed',
        resultReference: { uri: `${AGENT_RESULT_URI_PREFIX}${resultHash}`, conversationId: id } }] : undefined,
    }))
    const view = { id, title: '试点容量', updatedAt: 100_000, messages }
    const archive = JSON.stringify(view)
    const oldFile = join(legacy, `${id}.json`)
    writeFileSync(oldFile, archive)
    const repo = open(directory)
    expect(importLegacyArchive(repo, { directory: legacy, id }).status).toBe('imported')
    const active = repo.activatePilot(id, archive, null, () => bytes)
    if (active.status !== 'active') throw new Error('未能启用试点')
    const originals = messages.slice(0, -1)
    const volume = JSON.stringify({ version: 1, batches: { 1: originals } })
    const write = (head: ChatBranchSnapshot, summary: string, suffix: number) => repo.writePilot({
      source: head, operationId: `compact-${suffix}`,
      archive: JSON.stringify({ ...view, messages: messages.slice(-1), rollingSummary: summary,
        compressed: [{ batch: 1, summary, originalCount: originals.length, original: [] }] }),
      originals: volume, checkpoint: { id: `capacity-checkpoint-${suffix}`, batch: 1, summary, facts: [] },
    })
    const compact = write(active.source, '初次摘要', 1)
    if (compact.status !== 'saved') throw new Error('容量压缩失败')
    const regenerated = write(compact.source, '重生成的摘要', 2)
    if (regenerated.status !== 'saved') throw new Error('容量重生成失败')
    const child = repo.forkPilot({ source: regenerated.source, childId: 'capacity-child', through: 0, operationId: 'fork-capacity', title: '分叉' })
    if (child.status !== 'active') throw new Error('容量分叉失败')
    repo.close()

    const restored = open(directory)
    const parent = restored.readPilot(id)
    const fork = restored.readPilot(child.source.conversationId)
    if (parent.status !== 'active' || !parent.originals || fork.status !== 'active' || !fork.originals) throw new Error('分卷重开失败')
    expect(sha256(parent.originals)).toBe(sha256(volume))
    const decoded = JSON.parse(fork.originals).batches['1']
    expect(decoded[1].toolCalls[0].resultReference.conversationId).toBe(child.source.conversationId)
    decoded[1].toolCalls[0].resultReference.conversationId = id
    expect(sha256(JSON.stringify(decoded))).toBe(sha256(JSON.stringify(originals)))
    expect(restored.readPilotToolResult(child.source.conversationId, null, resultHash)).toEqual(bytes)
  }, 60_000)

  // 直接约束测试连接，避免依赖文件权限或填满运行机器的磁盘。为提交和回读预留 Windows 磁盘同步时间。
  it.each(['BUSY', 'FULL'] as const)('真实 SQLITE_%s 时保留事件和水位，解除故障后同一操作可重试', (fault) => {
    const directory = tempDirectory()
    const db = new DatabaseSync(join(directory, 'sessions.db'))
    const repo = new ConversationRepository(db, new ConversationBlobStore(join(directory, 'blobs')),
      new ConversationBlobStore(join(directory, 'migration-backups')))
    connections.push(repo)
    migrateConversationSchema(db)
    const initial = repo.createChat(conversation)!
    const saved = append(repo, initial, 'first', [message(1)])
    const events = [message(2), message(3, '页数受限的 SQLite 写入负载'.repeat(12_000))]
    const locker = openSqlite(directory)
    const { max_page_count: originalLimit } = db.prepare('PRAGMA max_page_count').get() as { max_page_count: number }

    if (fault === 'BUSY') {
      db.exec('PRAGMA busy_timeout = 0')
      locker.exec('BEGIN IMMEDIATE')
    } else {
      const { page_count } = db.prepare('PRAGMA page_count').get() as { page_count: number }
      db.exec(`PRAGMA max_page_count = ${page_count}`)
    }
    try {
      expect(sqliteCode(() => repo.appendEvents(saved, 'retry', events))).toBe(fault === 'BUSY' ? 5 : 13)
      expect(repo.readSnapshot(conversation)).toEqual(saved)
      expect(repo.readEvents(saved)).toEqual([{ ...message(1), seq: 1 }])
      expect(db.prepare('SELECT COUNT(*) AS total FROM conversation_events').get()).toEqual({ total: 1 })
      expect(db.prepare('SELECT COUNT(*) AS total FROM conversation_append_operations').get()).toEqual({ total: 1 })
    } finally {
      if (fault === 'BUSY') locker.exec('ROLLBACK')
      else db.exec(`PRAGMA max_page_count = ${originalLimit}`)
    }

    const retried = append(repo, saved, 'retry', events)
    expect(repo.readEvents(retried)?.map(event => event.eventId)).toEqual(['message-1', 'message-2', 'message-3'])
    expect(repo.appendEvents(saved, 'retry', events)).toEqual({ status: 'already-appended', snapshot: retried })
  }, 30_000)
})
