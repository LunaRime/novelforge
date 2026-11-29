import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openConversationRepository, ConversationRepository } from '../../electron/agent-context/conversation-repository'
import { ConversationBlobStore } from '../../electron/agent-context/blob-store'
import { CONVERSATION_SCHEMA_VERSION, CONVERSATION_SCHEMA_V1, CONVERSATION_SCHEMA_V2 } from '../../electron/agent-context/schema'
import { submitChatCheckpoint, type ConversationEventInput, type PreparedChatCheckpoint } from '../core'

const branch = { conversationId: 'conversation-a', branchId: 'branch-a', projectId: 'project-a' }
const roots: string[] = []
const connections: Array<{ close(): void }> = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nf-conversation-ledger-'))
  roots.push(root)
  return root
}

function open(root: string): ConversationRepository {
  const repo = openConversationRepository(root)
  connections.push(repo)
  return repo
}

function inspect(root: string): DatabaseSync {
  const db = new DatabaseSync(join(root, 'sessions.db'))
  connections.push(db)
  return db
}

afterEach(() => {
  for (const connection of connections.splice(0).reverse()) connection.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function message(eventId: string, text = eventId): ConversationEventInput {
  return { eventId, kind: 'message', role: 'user', createdAtMs: 10, payload: { kind: 'inline', text } }
}

describe('SQLite 会话账本', () => {
  it('重启后保留事件顺序、会话版本和可重复读取的来源水位', () => {
    const root = tempRoot()
    const repo = open(root)
    const source = repo.createChat(branch)!
    expect(source).toEqual({ ...branch, kind: 'chat', revision: 0, eventWatermark: 0 })
    const events = [message('m1', '第一条'), message('m2', '第二条')]
    const saved = { ...source, revision: 1, eventWatermark: 2 }
    expect(repo.appendEvents(source, 'append-a', events)).toEqual({ status: 'appended', snapshot: saved })
    repo.close()

    const reopened = open(root)
    expect(reopened.readSnapshot(branch)).toEqual(saved)
    expect(reopened.readEvents(saved)).toEqual(events.map((event, index) => ({ ...event, seq: index + 1 })))
    expect(reopened.readEvents(source)).toEqual([])
    expect(inspect(root).prepare('PRAGMA user_version').get()).toEqual({ user_version: CONVERSATION_SCHEMA_VERSION })
  })

  it('两条独立 SQLite 连接只能有一个写入同一版本，重放返回原回执', () => {
    const root = tempRoot()
    const primary = open(root)
    const secondary = open(root)
    const source = primary.createChat(branch)!
    expect(secondary.readSnapshot(branch)).toEqual(source)
    const event = message('m1')
    const saved = { ...source, revision: 1, eventWatermark: 1 }
    expect(primary.appendEvents(source, 'append-a', [event])).toEqual({ status: 'appended', snapshot: saved })
    expect(secondary.appendEvents(source, 'append-b', [message('m2')])).toEqual({ status: 'conflict' })
    expect(secondary.appendEvents(saved, 'append-next', [message('m-next')])).toMatchObject({ status: 'appended' })
    expect(secondary.appendEvents(source, 'append-a', [event])).toEqual({ status: 'already-appended', snapshot: saved })
    expect(primary.appendEvents(source, 'append-a', [message('m1', '替换正文')])).toEqual({ status: 'conflict' })
    expect(secondary.readEvents(saved)).toEqual([{ ...event, seq: 1 }])
  })

  it('项目、分支或事件 ID 冲突时保持原历史', () => {
    const repo = open(tempRoot())
    const source = repo.createChat(branch)!
    expect(repo.createChat({ ...branch, projectId: 'project-b' })).toBeNull()
    expect(repo.createChat({ ...branch, branchId: 'other' })).toBeNull()
    expect(repo.appendEvents({ ...source, projectId: 'project-b' }, 'other', [message('wrong')])).toEqual({ status: 'conflict' })
    expect(repo.readEvents({ ...source, projectId: 'project-b' })).toBeNull()
    expect(repo.appendEvents(source, 'duplicate', [message('a'), message('a')])).toEqual({ status: 'invalid-event' })
    expect(repo.appendEvents(source, 'first', [message('a')])).toMatchObject({ status: 'appended' })
    const head = repo.readSnapshot(branch)!
    expect(repo.appendEvents(head, 'second', [message('b'), message('a')])).toEqual({ status: 'conflict' })
    expect(repo.readSnapshot(branch)).toEqual(head)
    expect(repo.readEvents(head)?.map(event => event.eventId)).toEqual(['a'])
  })

  it('附加原文只接受已经写入并核验的分卷，重启后能读回同一批字节', () => {
    const root = tempRoot()
    const repo = open(root)
    const source = repo.createChat(branch)!
    const bytes = Buffer.from('工具返回的原文 \u{1f41f}', 'utf8')
    const ref = repo.storeBlob(bytes)
    expect(repo.storeBlob(bytes)).toEqual(ref)
    const blobEvent: ConversationEventInput = { ...message('blob-event'), payload: { kind: 'blob', ref } }
    const missing: ConversationEventInput = { ...blobEvent, payload: { kind: 'blob', ref: { ...ref, sha256: 'a'.repeat(64) } } }
    expect(repo.appendEvents(source, 'missing', [message('first'), missing])).toEqual({ status: 'unavailable-blob' })
    expect(repo.readSnapshot(branch)).toEqual(source)
    expect(repo.appendEvents(source, 'ready', [blobEvent])).toMatchObject({ status: 'appended' })
    repo.close()

    const reopened = open(root)
    expect(reopened.readBlob(ref)).toEqual(bytes)
    expect(reopened.readEvents(reopened.readSnapshot(branch)!)).toEqual([{ ...blobEvent, seq: 1 }])
    writeFileSync(join(root, 'blobs', `${ref.sha256}.bin`), Buffer.alloc(bytes.length))
    expect(reopened.readBlob(ref)).toBeNull()
    expect(reopened.appendEvents(reopened.readSnapshot(branch)!, 'bad', [
      { ...blobEvent, eventId: 'corrupted' },
    ])).toEqual({ status: 'unavailable-blob' })
  })

  it('SQLite 第二次插入失败时回滚之前的事件，保留原版本并允许重试', () => {
    const root = tempRoot()
    const repo = open(root)
    const source = repo.createChat(branch)!
    const db = inspect(root)
    db.exec(`CREATE TRIGGER fail_second_event BEFORE INSERT ON conversation_events
      WHEN NEW.event_id = 'm2' BEGIN SELECT RAISE(ABORT, 'test interrupted insert'); END;`)
    const events = [message('m1'), message('m2')]

    expect(() => repo.appendEvents(source, 'retry-me', events)).toThrow('test interrupted insert')
    expect(repo.readSnapshot(branch)).toEqual(source)
    expect(db.prepare('SELECT COUNT(*) AS count FROM conversation_events').get()).toEqual({ count: 0 })
    db.exec('DROP TRIGGER fail_second_event')
    expect(repo.appendEvents(source, 'retry-me', events)).toMatchObject({
      status: 'appended', snapshot: { revision: 1, eventWatermark: 2 },
    })
  })

  it('未知高版本和其他用途的 SQLite 库保留原来内容', () => {
    const root = tempRoot()
    const repo = open(root)
    repo.createChat(branch)
    repo.close()
    const db = inspect(root)
    db.exec('PRAGMA user_version = 99')
    expect(() => open(root)).toThrow(/version/i)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 99 })

    const unrelated = tempRoot()
    const unrelatedDb = inspect(unrelated)
    unrelatedDb.exec('CREATE TABLE sqliteextra (data TEXT); INSERT INTO sqliteextra VALUES (\'保留\')')
    expect(() => open(unrelated)).toThrow(/database/i)
    expect(unrelatedDb.prepare('SELECT data FROM sqliteextra').get()).toEqual({ data: '保留' })
  })
})

function preparedCheckpoint(repo: ConversationRepository): PreparedChatCheckpoint {
  const source = repo.readSnapshot(branch)!
  return {
    source, checkpointId: 'checkpoint-a', firstEventSeq: 1, lastEventSeq: source.eventWatermark,
    sourceManifestHash: repo.manifestForRange(source, 1, source.eventWatermark)!,
  }
}

describe('SQLite 检查点与独立 schema 升级', () => {
  it('空库和 v1 升级使用同一 schema，保留旧事件及重试回执', () => {
    const root = tempRoot()
    const db = inspect(root)
    db.exec(CONVERSATION_SCHEMA_V1)
    const old = new ConversationRepository(db, new ConversationBlobStore(join(root, 'blobs')),
      new ConversationBlobStore(join(root, 'migration-backups')))
    const source = old.createChat(branch)!
    const event = message('legacy')
    expect(old.appendEvents(source, 'legacy-operation', [event])).toMatchObject({ status: 'appended' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 })

    const upgraded = open(root)
    const freshRoot = tempRoot()
    open(freshRoot)
    const freshDb = inspect(freshRoot)
    const schema = (connection: DatabaseSync) => connection.prepare(
      "SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name",
    ).all()
    expect(schema(db)).toEqual(schema(freshDb))
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: CONVERSATION_SCHEMA_VERSION })
    const head = upgraded.readSnapshot(branch)!
    expect(upgraded.readEvents(head)).toEqual([{ ...event, seq: 1 }])
    expect(upgraded.appendEvents(source, 'legacy-operation', [event])).toEqual({ status: 'already-appended', snapshot: head })
  })

  it('升级第二条 DDL 失败时整个迁移回滚，旧版本可重开', () => {
    const root = tempRoot()
    const db = inspect(root)
    db.exec(CONVERSATION_SCHEMA_V1)
    db.exec('CREATE TABLE conversation_active_checkpoints (test_only INTEGER)')
    expect(() => open(root)).toThrow(/already exists/)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'conversation_checkpoints'").get()).toBeUndefined()
    db.exec('DROP TABLE conversation_active_checkpoints')
    expect(open(root).createChat(branch)).not.toBeNull()
  })

  it('v2 升级保留已安装的检查点和活动指针', async () => {
    const root = tempRoot()
    const db = inspect(root)
    db.exec(CONVERSATION_SCHEMA_V1 + CONVERSATION_SCHEMA_V2)
    const old = new ConversationRepository(db, new ConversationBlobStore(join(root, 'blobs')),
      new ConversationBlobStore(join(root, 'migration-backups')))
    const source = old.createChat(branch)!
    old.appendEvents(source, 'pre-upgrade', [message('legacy')])
    const checkpoint = preparedCheckpoint(old)
    const summary = old.storeBlob(Buffer.from('升级前摘要'))
    expect(old.stageCheckpoint(checkpoint, summary)).toEqual({ status: 'staged' })
    expect(await submitChatCheckpoint(checkpoint, old)).toMatchObject({ status: 'committed' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })

    const upgraded = open(root)
    const head = upgraded.readSnapshot(branch)!
    expect(upgraded.readActiveCheckpoint(head)).toEqual({ checkpoint, summary, committedRevision: head.revision })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: CONVERSATION_SCHEMA_VERSION })
  })

  it('通过 Core 提交检查点，重启后头指针可读且原始历史可恢复', async () => {
    const root = tempRoot()
    const repo = open(root)
    const initial = repo.createChat(branch)!
    expect(repo.appendEvents(initial, 'append', [message('original')])).toMatchObject({ status: 'appended' })
    const checkpoint = preparedCheckpoint(repo)
    const summary = repo.storeBlob(Buffer.from('待提交摘要'))

    expect(repo.stageCheckpoint(checkpoint, summary)).toEqual({ status: 'staged' })
    expect(repo.stageCheckpoint(checkpoint, summary)).toEqual({ status: 'already-staged' })
    expect(repo.readActiveCheckpoint(checkpoint.source)).toBeNull()
    expect(await submitChatCheckpoint(checkpoint, repo)).toEqual({ status: 'committed', checkpointId: checkpoint.checkpointId })
    repo.close()

    const recovered = open(root)
    const head = recovered.readSnapshot(branch)!
    expect(head).toEqual({ ...checkpoint.source, revision: checkpoint.source.revision + 1 })
    expect(recovered.readActiveCheckpoint(head)).toEqual({
      checkpoint, summary, committedRevision: head.revision,
    })
    expect(recovered.readActiveCheckpoint(checkpoint.source)).toBeNull()
    expect(recovered.readEvents(head)).toEqual([{ ...message('original'), seq: 1 }])
    expect(await submitChatCheckpoint(checkpoint, recovered)).toEqual({
      status: 'already-committed', checkpointId: checkpoint.checkpointId,
    })
    expect(await submitChatCheckpoint({ ...checkpoint, sourceManifestHash: 'wrong' }, recovered)).toEqual({ status: 'conflict' })
  })

  it('检查点拒绝过期 revision，引用的原文或摘要缺损时拒绝安装', async () => {
    const root = tempRoot()
    const repo = open(root)
    const source = repo.createChat(branch)!
    const original = repo.storeBlob(Buffer.from('原始回执'))
    const event: ConversationEventInput = { ...message('m1'), payload: { kind: 'blob', ref: original } }
    repo.appendEvents(source, 'append', [event])
    const checkpoint = preparedCheckpoint(repo)
    const summary = repo.storeBlob(Buffer.from('草稿摘要'))
    expect(repo.stageCheckpoint({ ...checkpoint, sourceManifestHash: 'wrong' }, summary)).toEqual({ status: 'conflict' })
    expect(repo.stageCheckpoint(checkpoint, summary)).toEqual({ status: 'staged' })
    const originalPath = join(root, 'blobs', `${original.sha256}.bin`)
    rmSync(originalPath)
    expect(await submitChatCheckpoint(checkpoint, repo)).toEqual({ status: 'conflict' })
    expect(repo.readSnapshot(branch)).toEqual(checkpoint.source)
    repo.storeBlob(Buffer.from('原始回执'))

    const summaryPath = join(root, 'blobs', `${summary.sha256}.bin`)
    writeFileSync(summaryPath, '损坏文件')
    expect(await submitChatCheckpoint(checkpoint, repo)).toEqual({ status: 'conflict' })
    expect(repo.readActiveCheckpoint(checkpoint.source)).toBeNull()
    rmSync(summaryPath)
    repo.storeBlob(Buffer.from('草稿摘要'))

    expect(repo.appendEvents(checkpoint.source, 'newer', [message('m2')])).toMatchObject({ status: 'appended' })
    expect(await submitChatCheckpoint(checkpoint, repo)).toEqual({ status: 'conflict' })
    expect(repo.readEvents(repo.readSnapshot(branch)!)?.map(event => event.eventId)).toEqual(['m1', 'm2'])
  })

  it('安装检查点末尾写入失败时恢复旧头指针和版本，原请求可重试', async () => {
    const root = tempRoot()
    const repo = open(root)
    const initial = repo.createChat(branch)!
    repo.appendEvents(initial, 'append', [message('original')])
    const first = preparedCheckpoint(repo)
    const summary = repo.storeBlob(Buffer.from('摘要'))
    repo.stageCheckpoint(first, summary)
    await submitChatCheckpoint(first, repo)
    const previous = repo.readSnapshot(branch)!
    const second = { ...preparedCheckpoint(repo), checkpointId: 'checkpoint-b' }
    repo.stageCheckpoint(second, summary)

    const db = inspect(root)
    db.exec(`CREATE TRIGGER fail_rev BEFORE UPDATE OF revision ON conversations
      BEGIN SELECT RAISE(ABORT, 'test interrupted checkpoint'); END;`)
    await expect(submitChatCheckpoint(second, repo)).rejects.toThrow('test interrupted checkpoint')
    expect(repo.readSnapshot(branch)).toEqual(previous)
    expect(repo.readActiveCheckpoint(previous)?.checkpoint.checkpointId).toBe(first.checkpointId)
    db.exec('DROP TRIGGER fail_rev')
    expect(await submitChatCheckpoint(second, repo)).toEqual({ status: 'committed', checkpointId: second.checkpointId })
    expect(repo.readActiveCheckpoint(repo.readSnapshot(branch)!)?.checkpoint.checkpointId).toBe(second.checkpointId)
  })
})
