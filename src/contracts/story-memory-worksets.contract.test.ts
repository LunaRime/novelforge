import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { MemoryWorksets, memoryWorksetSourceHash, WORKSET_SCHEMA_V1, type MemoryWorksetSnapshot } from '../../electron/story-memory/worksets'
import { projectConversationWorkset } from '../../electron/story-memory/conversation-worksets'

const scope = { projectId: '作品甲', storyBranchId: '主线', conversationId: '会话甲', conversationBranchId: '聊天主线', taskId: '续写任务' }
const snapshot: MemoryWorksetSnapshot = {
  goal: '继续写第十章', constraints: ['不能修改作者锁定的正文'],
  receipts: [{ kind: 'tool', receiptId: '回执甲' }], nextSteps: ['检查第九章证据'], unresolved: ['钥匙尚未交接'],
  sources: [{ kind: 'draft', sourceId: '章节甲', revisionId: '草稿甲', contentHash: 'a'.repeat(64) }],
}
const key = { ...scope, sourceRevisionSetHash: memoryWorksetSourceHash(snapshot.sources) }
const verified = { sourceCurrent: () => true, receiptCurrent: () => true }

function withDatabase(work: (open: () => { db: DatabaseSync; worksets: MemoryWorksets }) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'novelforge-workset-'))
  const connections: DatabaseSync[] = []
  try {
    work(() => {
      const db = new DatabaseSync(join(directory, 'memory.db'))
      connections.push(db)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec(WORKSET_SCHEMA_V1)
      return { db, worksets: new MemoryWorksets(db, scope.projectId) }
    })
  } finally {
    for (const connection of connections) connection.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('临时任务工作集', () => {
  it('从已提交的聊天视图恢复最新任务和工具回执，忽略较旧视图与跨会话回执', () => withDatabase(open => {
    const { worksets } = open()
    const source = { kind: 'chat' as const, projectId: scope.projectId, conversationId: 'chat_1', branchId: 'branch-1', revision: 9, eventWatermark: 9 }
    const completed = { id: 'tool-1', toolName: 'search', status: 'completed', resultReference: {
      conversationId: source.conversationId, uri: `agent-result://${'a'.repeat(64)}`,
    } }
    const messages = [{ id: 'user', role: 'user', content: '继续写作' }, { id: 'response', role: 'assistant', content: '', streaming: true,
      toolCalls: [completed, { ...completed, resultReference: { ...completed.resultReference, conversationId: 'other' } },
        { id: 'tool-2', toolName: 'write', status: 'waiting_confirm' }] }]
    const state = { source, archive: JSON.stringify({ id: source.conversationId, messages }) }
    const verify = (hash: string) => hash === 'a'.repeat(64)
    const active = projectConversationWorkset(worksets, state, verify, 1000)!
    expect(active).toMatchObject({ status: 'active', goal: '继续写作', toolReceiptCount: 1, nextSteps: ['write'] })
    const reopened = open().worksets
    expect(projectConversationWorkset(reopened, state, verify, 2000)).toEqual(active)
    expect(projectConversationWorkset(reopened, state, () => false, 2000)).toBeUndefined()
    const complete = { source: { ...source, revision: 10 }, archive: JSON.stringify({ id: source.conversationId,
      messages: [messages[0], { ...messages[1], streaming: false, content: '已完成', toolCalls: [completed] }] }) }
    expect(projectConversationWorkset(reopened, complete, verify, 3000)).toMatchObject({ status: 'archived', revision: 3 })
    expect(projectConversationWorkset(worksets, state, verify, 4000)).toBeUndefined()
    expect(projectConversationWorkset(worksets, { ...complete, archive: null, source: { ...source, revision: 11 } }, verify, 4000)).toBeUndefined()
    expect(projectConversationWorkset(reopened, complete, verify, 5000)).toBeUndefined()
  }))
  it('重新打开数据库时核对来源和实际回执，区分作品、剧情分支和聊天分支', () => withDatabase(open => {
    const { worksets } = open()
    expect(worksets.put({ key, snapshot, expectedRevision: null, atMs: 1000 }, verified)).toEqual({ status: 'saved', revision: 1 })
    const reopened = open().worksets
    expect(reopened.readCurrent(scope, verified)).toMatchObject({ status: 'active', key, revision: 1, snapshot })
    expect(reopened.read(key, { ...verified, receiptCurrent: () => false })).toMatchObject({ status: 'stale', revision: 1, reason: 'receipt' })
    expect(reopened.read(key, { ...verified, sourceCurrent: () => false })).toMatchObject({ status: 'stale', revision: 1, reason: 'source' })
    expect(reopened.read({ ...key, projectId: '作品乙' }, verified)).toEqual({ status: 'invalid' })
    expect(reopened.readCurrent({ ...scope, storyBranchId: '支线' }, verified)).toEqual({ status: 'missing' })
    expect(reopened.readCurrent({ ...scope, conversationBranchId: '聊天支线' }, verified)).toEqual({ status: 'missing' })
  }))

  it('换草稿版本要比较旧工作集版本，迟到的写入不能替换最新任务', () => withDatabase(open => {
    const { worksets } = open()
    const second = open().worksets
    expect(worksets.put({ key, snapshot, expectedRevision: null, atMs: 1000 }, verified)).toEqual({ status: 'saved', revision: 1 })
    const current = { ...snapshot, sources: [{ ...snapshot.sources[0], revisionId: '草稿乙' }] }
    const newKey = { ...key, sourceRevisionSetHash: memoryWorksetSourceHash(current.sources) }
    expect(second.put({ key: newKey, snapshot: current, expectedRevision: null, atMs: 2000 }, verified)).toEqual({ status: 'conflict' })
    expect(second.put({ key: newKey, snapshot: current, expectedRevision: 1, atMs: 2000 }, verified)).toEqual({ status: 'saved', revision: 2 })
    expect(worksets.put({ key, snapshot, expectedRevision: 1, atMs: 3000 }, verified)).toEqual({ status: 'conflict' })
    expect(worksets.readCurrent(scope, verified)).toMatchObject({ status: 'active', key: newKey, revision: 2, snapshot: current })
    expect(worksets.read(key, verified)).toMatchObject({ status: 'archived', revision: 1, snapshot })
  }))

  it('只失效同剧情分支的草稿工作集，到期只清理已归档临时副本', () => withDatabase(open => {
    const { db, worksets } = open()
    const other = { ...key, storyBranchId: '独立支线' }
    for (const entry of [key, other]) expect(worksets.put({ key: entry, snapshot, expectedRevision: null, atMs: 1000 }, verified)).toEqual({ status: 'saved', revision: 1 })
    expect(worksets.invalidateDraft(scope.storyBranchId, '章节甲', '草稿甲')).toBe(1)
    expect(worksets.read(key, verified)).toMatchObject({ status: 'stale', reason: 'source', revision: 2 })
    expect(worksets.read(other, verified)).toMatchObject({ status: 'active', revision: 1 })
    expect(worksets.expire(2000)).toBe(0)
    expect(worksets.archive(key, 1, 1500)).toEqual({ status: 'conflict' })
    expect(worksets.archive(key, 2, 1500)).toEqual({ status: 'saved', revision: 3 })
    expect(worksets.expire(1499)).toBe(0)
    expect(worksets.expire(1500)).toBe(1)
    expect(worksets.read(key, verified)).toEqual({ status: 'missing' })
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_workset_sources').get()).toEqual({ count: 1 })
  }))

  it('拒绝假回执和伪造来源集，并在写入来源引用失败时保留原工作集', () => withDatabase(open => {
    const { db, worksets } = open()
    const initial = { key, snapshot, expectedRevision: null, atMs: 1000 }
    expect(worksets.put({ ...initial, key: { ...key, sourceRevisionSetHash: 'd'.repeat(64) } }, verified)).toEqual({ status: 'invalid' })
    expect(worksets.put(initial, { ...verified, receiptCurrent: () => false })).toEqual({ status: 'stale' })
    expect(worksets.put(initial, verified)).toEqual({ status: 'saved', revision: 1 })
    const next = { ...snapshot, sources: [{ ...snapshot.sources[0], revisionId: '草稿乙' }] }
    db.exec(`CREATE TEMP TRIGGER fail_reference BEFORE INSERT ON memory_workset_sources BEGIN SELECT RAISE(ABORT, 'fixture'); END`)
    expect(() => worksets.put({ key: { ...key, sourceRevisionSetHash: memoryWorksetSourceHash(next.sources) },
      snapshot: next, expectedRevision: 1, atMs: 2000 }, verified)).toThrow('fixture')
    expect(worksets.readCurrent(scope, verified)).toMatchObject({ status: 'active', revision: 1, snapshot })
  }))
})
