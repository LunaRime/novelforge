import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, rename, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterAll, describe, expect, test, vi } from 'vitest'
import type { ConversationPilotRead } from '../../src/shared/conversation-pilot'
import type { AgentResultWriteReceipt } from '../../src/shared/agent-result-reference'
import { computePrefixFingerprint } from '../../src/shared/agent-record-fingerprint'
import { openProjectStoryMemory } from '../story-memory/project'
import { grantDirectory, registerFSController, revokeGrantedPath } from './fs-controller'

const { handlers, project, temp, connections } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await vi.importActual<typeof import('node:os')>('node:os')
  const { join } = await import('node:path')
  return {
    handlers: new Map<string, (_event: unknown, ...args: unknown[]) => Promise<unknown>>(),
    connections: [] as Array<{ close(): void }>,
    project: { path: null as string | null, db: null as { name: string; open: boolean; memory: boolean } | null },
    temp: mkdtempSync(join(tmpdir(), 'nf-fs-pilot-')),
  }
})
vi.mock('electron', () => ({}))
vi.mock('../utils/logger', async original => ({
  ...await original<typeof import('../utils/logger')>(),
  // 故障注入会产生警告。测试不启动异步日志流，以免 Windows 清理临时目录时仍在打开文件。
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('node:os', async original => {
  const os = await original<typeof import('node:os')>()
  return { ...os, default: { ...os, homedir: () => join(temp, 'isolated-user') } }
})
vi.mock('../utils/config-utils', async original => ({
  ...await original<typeof import('../utils/config-utils')>(), NOVELFORGE_HOME: join(temp, 'home'),
}))
vi.mock('../database', () => ({ getCurrentProjectPath: () => project.path, getProjectDb: () => project.db }))
vi.mock('../agent-context/conversation-repository', async original => {
  const actual = await original<typeof import('../agent-context/conversation-repository')>()
  return { ...actual, openConversationRepository: (directory: string) => {
    const repository = actual.openConversationRepository(directory)
    connections.push(repository)
    return repository
  } }
})
vi.mock('../security/ipc-guard', () => ({
  guardedHandle: (name: string, handler: never) => handlers.set(name, handler),
}))

registerFSController()
const call = (name: string, ...args: unknown[]) => handlers.get(name)!(null, ...args)
const archivePath = (id: string, originals = false) => join(temp, 'home', 'agent-archive', `${id}${originals ? '.originals' : ''}.json`)
const dataDir = (root: string) => join(root, '.novelforge')
const projectIdentity = (root: string) => join(dataDir(root), 'agent-ledger-project-id')

function createProject() {
  const root = realpathSync(mkdtempSync(join(temp, 'work-')))
  mkdirSync(dataDir(root))
  writeFileSync(join(dataDir(root), 'vela.db'), '')
  return root
}

function openProject(root: string) {
  project.path = root
  project.db = { name: join(dataDir(root), 'vela.db'), open: true, memory: false }
}

function archive(id: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ id, title: '旧归档', updatedAt: 42, messages: [{ id: 'm', role: 'user', content: '中文原文' }], ...extra })
}

async function activate(id: string) {
  const value = await call('fs:agent-ledger-activate', id) as ConversationPilotRead
  if (value.status !== 'active') throw new Error(`试点启用失败 ${value.status}`)
  return value
}

afterAll(() => {
  // Windows 上打开的 SQLite 文件不能删除。关闭模块私有连接后再清理本次测试目录。
  for (const connection of connections) connection.close()
  rmSync(temp, { recursive: true, force: true })
})

describe('会话账本主进程入口', () => {
  test('试点启用前沿用旧档，启用后旧入口只能读取账本视图', async () => {
    const id = 'Legacy-archive'
    const original = archive(id)
    const volume = JSON.stringify({ version: 1, batches: {} })
    expect(await call('fs:agent-archive-write', id, original)).toEqual({ success: true })
    expect(await call('fs:agent-archive-original-write', id, volume)).toEqual({ success: true })
    expect(await call('fs:agent-archive-list')).toEqual([{ id, title: '旧归档', updatedAt: 42 }])
    expect(await call('fs:agent-ledger-read', id)).toEqual({ status: 'legacy' })
    expect(existsSync(join(temp, 'home', 'agent-v2'))).toBe(false)
    expect(await call('fs:agent-ledger-activate', id, archive(id, { title: '旧窗口所见' }))).toEqual({ status: 'unavailable' })
    expect(await call('fs:agent-ledger-read', id)).toEqual({ status: 'legacy' })

    const active = await activate(id)
    expect(active.source.projectId).toBeNull()
    expect(await call('fs:agent-archive-list')).toEqual([{ id, title: '旧归档', updatedAt: 42, ledger: true }])
    for (const candidate of [id, id.toLowerCase()]) {
      expect(await call('fs:agent-archive-write', candidate, 'overwrite')).toEqual({ success: false })
      expect(await call('fs:agent-archive-original-write', candidate, 'overwrite')).toEqual({ success: false })
      expect(await call('fs:agent-archive-delete', candidate)).toEqual({ success: false })
      expect(await call('fs:agent-archive-original-delete', candidate)).toEqual({ success: false })
    }

    const updated = archive(id, { title: '新标题' })
    const operation = { source: active.source, operationId: 'update-title', archive: updated, originals: null }
    const saved = await call('fs:agent-ledger-write', operation)
    expect(saved).toMatchObject({ status: 'saved' })
    expect(await call('fs:agent-ledger-write', operation)).toEqual(saved)
    expect(await call('fs:agent-ledger-write', { ...operation, operationId: 'stale' })).toEqual({ status: 'conflict' })
    expect(await call('fs:agent-archive-read', id)).toBe(updated)
    expect(await call('fs:agent-archive-original-read', id)).toEqual({ success: true, content: null })
    expect(await call('fs:write-file', archivePath(id), 'overwrite')).toMatchObject({ success: false })
    expect(await call('fs:delete-file', archivePath(id, true))).toMatchObject({ success: false })
    expect(await readFile(archivePath(id), 'utf8')).toBe(original)
    expect(await readFile(archivePath(id, true), 'utf8')).toBe(volume)

    const head = await activate(id)
    expect(await call('fs:agent-ledger-write', { source: head.source, operationId: 'delete', archive: null })).toMatchObject({ status: 'saved' })
    expect(await call('fs:agent-ledger-read', id)).toEqual({ status: 'deleted' })
    expect(await call('fs:agent-archive-list')).toEqual([])
    expect(await call('fs:agent-archive-read', id)).toBeNull()
    expect(await readFile(archivePath(id), 'utf8')).toBe(original)
  })


  test('经验提交后未收确认会幂等重放，隔离其它作品并从删除回执撤回来源', async () => {
    const root = createProject()
    const other = createProject()
    openProject(root)
    const id = 'experience-outbox-replay'
    const savedBefore = archive(id, { projectPath: root })
    expect(await call('fs:agent-archive-write', id, savedBefore)).toEqual({ success: true })
    const before = await activate(id)
    const changed = archive(id, {
      projectPath: root, messages: [
        { id: 'remember', role: 'user', content: '本书记住 多用短句', createdAt: 2 },
        { id: 'reply', role: 'assistant', content: '会在本书中使用短句。', createdAt: 3 },
      ],
    })
    const ledger = new DatabaseSync(join(temp, 'home', 'agent-v2', 'sessions.db'))
    const experience = () => handlers.get('experience:list')!({ sender: { id: 1 } }, 'project')
    try {
      ledger.exec(`CREATE TRIGGER fail_experience_ack BEFORE UPDATE OF project_pending ON conversation_experience_scans
        WHEN NEW.project_pending=0 BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END`)
      expect(await call('fs:agent-ledger-write', { source: before.source, operationId: 'remember', archive: changed }))
        .toMatchObject({ status: 'saved' })
      expect(ledger.prepare('SELECT project_pending FROM conversation_experience_scans WHERE conversation_id=?').get(id))
        .toMatchObject({ project_pending: 1 })
      ledger.exec('DROP TRIGGER fail_experience_ack')
      expect(await experience()).toMatchObject({
        completedTurns: 1, entries: [{ status: 'active', action: '多用短句', evidenceRefs: [{ messageId: 'remember' }] }],
      })
      expect(ledger.prepare('SELECT project_pending FROM conversation_experience_scans WHERE conversation_id=?').get(id))
        .toBeUndefined()
      openProject(other)
      expect(await experience()).toMatchObject({ completedTurns: 0, entries: [] })
      openProject(root)
      const head = await call('fs:agent-ledger-read', id) as Extract<ConversationPilotRead, { status: 'active' }>
      expect(await call('fs:agent-ledger-write', { source: head.source, operationId: 'withdraw', archive: null }))
        .toMatchObject({ status: 'saved' })
      expect(await experience()).toMatchObject({ completedTurns: 0, entries: [{ status: 'stale', evidenceRefs: [] }] })
    } finally {
      ledger.close()
      project.path = null
      project.db = null
    }
  })
  test('只为启用记忆的绑定作品恢复已提交的工作集，记忆故障不丢失聊天回执', async () => {
    const first = createProject()
    const second = createProject()
    openProject(first)
    const id = 'project-workset'
    const original = archive(id, { projectPath: first })
    expect(await call('fs:agent-archive-write', id, original)).toEqual({ success: true })
    const activated = await activate(id)
    const projectId = activated.source.projectId!
    expect(projectId).toBeTruthy()
    expect(await call('fs:agent-ledger-read', id)).not.toHaveProperty('workset')
    expect(existsSync(join(dataDir(first), 'memory-v2'))).toBe(false)
    const memory = openProjectStoryMemory(first, projectId, true)!
    memory.enable()
    memory.close()
    const active = await call('fs:agent-ledger-read', id) as ConversationPilotRead
    expect(active).toMatchObject({ workset: { goal: '中文原文', status: 'active' } })
    openProject(second)
    expect(await call('fs:agent-ledger-read', id)).not.toHaveProperty('workset')
    openProject(first)

    const memoryDb = new DatabaseSync(join(dataDir(first), 'memory-v2', 'memory.db'))
    try {
      memoryDb.exec(`CREATE TRIGGER block_workset BEFORE UPDATE ON memory_worksets
        BEGIN SELECT RAISE(ABORT, 'test workset unavailable'); END`)
      const current = archive(id, { projectPath: first, messages: [{ id: 'm', role: 'user', content: '完成的任务' },
        { id: 'reply', role: 'assistant', content: '完成' }] })
      const saved = await call('fs:agent-ledger-write', { source: activated.source, operationId: 'finish-workset', archive: current })
      expect(saved).toMatchObject({ status: 'saved' })
      expect(await call('fs:agent-ledger-read', id)).toMatchObject({ status: 'active', archive: current })
      memoryDb.exec('DROP TRIGGER block_workset')
      expect(await call('fs:agent-ledger-read', id)).toMatchObject({ workset: { goal: '完成的任务', status: 'archived' } })
    } finally {
      memoryDb.close()
      project.path = null
      project.db = null
      const head = await call('fs:agent-ledger-read', id) as ConversationPilotRead
      if (head.status === 'active') {
        openProject(first)
        await call('fs:agent-ledger-write', { source: head.source, operationId: 'delete-workset', archive: null })
        project.path = null
        project.db = null
      }
    }
  })

  test('启用中的候选入队失败后，旧档可编辑并以新版本重新启用', async () => {
    const seed = 'activation-transaction-seed'
    expect(await call('fs:agent-archive-write', seed, archive(seed))).toEqual({ success: true })
    await activate(seed)
    const id = 'activation-transaction-retry'
    const original = [{ id: 'compacted', role: 'user', content: '已压缩原文' }]
    const data = archive(id, { compressed: [{ batch: 1, original, summary: '摘要', pendingExperience: {
      conversationId: id, originalHash: computePrefixFingerprint(JSON.stringify(original)), facts: ['待处理事实'],
    } }] })
    expect(await call('fs:agent-archive-write', id, data)).toEqual({ success: true })
    const db = new DatabaseSync(join(temp, 'home', 'agent-v2', 'sessions.db'))
    try {
      db.exec(`CREATE TRIGGER block_activation_outbox BEFORE INSERT ON conversation_experience_outbox
        BEGIN SELECT RAISE(ABORT, 'candidate write failed'); END;`)
      expect(await call('fs:agent-ledger-activate', id, data)).toEqual({ status: 'unavailable' })
      expect(await call('fs:agent-ledger-read', id)).toEqual({ status: 'legacy' })
      db.exec('DROP TRIGGER block_activation_outbox')
      const edited = JSON.stringify({ ...JSON.parse(data), title: '失败后继续编辑的版本' })
      expect(await call('fs:agent-archive-write', id, edited)).toEqual({ success: true })
      expect(await call('fs:agent-ledger-activate', id, edited)).toMatchObject({ status: 'active', activated: true })
      expect(await readFile(archivePath(id), 'utf8')).toBe(edited)
      expect(db.prepare('SELECT facts_json FROM conversation_experience_outbox WHERE conversation_id = ?').all(id))
        .toEqual([{ facts_json: '["待处理事实"]' }])
    } finally {
      db.exec('DROP TRIGGER IF EXISTS block_activation_outbox')
      db.close()
    }
  })

  test('作品身份跟随项目目录移动，切换和同目录重开拒绝排队写入', async () => {
    const owner = createProject()
    const other = createProject()
    const moved = join(temp, 'moved')
    openProject(owner)
    const id = 'bound'
    await call('fs:agent-archive-write', id, archive(id, { projectPath: owner }))
    expect(existsSync(projectIdentity(owner))).toBe(false)
    const active = await activate(id)
    expect(active.source.projectId).toBe(await readFile(projectIdentity(owner), 'utf8'))
    const update = { source: active.source, operationId: 'x', archive: active.archive }

    const queued = call('fs:agent-ledger-write', update)
    openProject(owner)
    expect(await queued).toEqual({ status: 'conflict' })
    openProject(other)
    expect(await call('fs:agent-ledger-write', update)).toEqual({ status: 'conflict' })
    expect(existsSync(projectIdentity(other))).toBe(false)

    await rename(owner, moved)
    openProject(moved)
    expect(await call('fs:agent-ledger-write', update)).toMatchObject({ status: 'saved' })
    project.path = null
    project.db = null
  })

  test('锁库期间不写回冻结旧档，解锁后在同一版本重试', { timeout: 10_000 }, async () => {
    const id = 'lock-test'
    const old = archive(id)
    await call('fs:agent-archive-write', id, old)
    const active = await activate(id)
    const db = new DatabaseSync(join(temp, 'home', 'agent-v2', 'sessions.db'))
    const operation = { source: active.source, operationId: 'retry', archive: archive(id, { title: '解锁重试' }) }
    try {
      db.exec('BEGIN IMMEDIATE')
      expect(await call('fs:agent-ledger-write', operation)).toEqual({ status: 'unavailable' })
      expect(await call('fs:agent-archive-write', id, operation.archive)).toEqual({ success: false })
      expect(await readFile(archivePath(id), 'utf8')).toBe(old)
      db.exec('ROLLBACK')
      // 清除模块状态，模拟新的主进程注册同样的 IPC 并从磁盘读取待提交意图。
      vi.resetModules()
      const restarted = await import('./fs-controller')
      restarted.registerFSController()
      expect(await call('fs:agent-ledger-read', id)).toMatchObject({ status: 'active', archive: old, pendingWrite: operation })
      expect(await call('fs:agent-ledger-write', operation)).toMatchObject({ status: 'saved' })
      expect(await call('fs:agent-ledger-read', id)).not.toHaveProperty('pendingWrite')
    } finally {
      registerFSController()
      db.close()
    }
  })

  test('工具结果先对账再分叉，恢复导出位于独立授权目录', async () => {
    const id = 'tool-parent'
    const childId = 'tool-child'
    const old = archive(id)
    await call('fs:agent-archive-write', id, old)
    const writeResult = async (text: string) => call('fs:agent-result-write', text, id, null) as Promise<AgentResultWriteReceipt>
    const stale = await writeResult('激活前未记录结果')
    expect(stale.success).toBe(true)
    const active = await activate(id)
    expect(await call('fs:agent-result-read', stale.reference?.uri, id)).toMatchObject({ success: false })

    const first = await writeResult('分叉点之前')
    const later = await writeResult('分叉点之后')
    expect(first.success && later.success).toBe(true)
    expect(await call('fs:agent-result-read', first.reference?.uri, id)).toMatchObject({ success: true, content: '分叉点之前' })
    const resultMessage = (id: string, result: AgentResultWriteReceipt) => ({
      id, role: 'assistant', content: '', toolCalls: [{ id: `call-${id}`, status: 'completed', resultReference: result.reference }],
    })
    const updated = archive(id, { messages: [resultMessage('first', first), resultMessage('later', later)] })
    expect(await call('fs:agent-ledger-write', { source: active.source, operationId: 'tools', archive: updated }))
      .toMatchObject({ status: 'saved' })
    const parent = await activate(id)
    // 验证工具结果由账本卷宗提供，源结果文件离线后仍可读。
    await rm(first.path!, { force: true })
    const fork = { source: parent.source, childId, operationId: 'fork', title: '首个结果', through: 0 }
    expect(await call('fs:agent-ledger-fork', fork)).toMatchObject({ status: 'active', source: { conversationId: childId } })
    expect(await call('fs:agent-result-read', first.reference?.uri, childId)).toMatchObject({ success: true, content: '分叉点之前' })
    expect(await call('fs:agent-result-read', later.reference?.uri, childId)).toMatchObject({ success: false })

    const directory = join(temp, 'exports')
    mkdirSync(directory)
    expect(await call('fs:agent-ledger-export', id, directory)).toEqual({ success: false })
    grantDirectory(directory)
    try {
      const result = await call('fs:agent-ledger-export', id, directory) as { success: boolean; path: string }
      expect(result.success).toBe(true)
      expect(await readFile(join(result.path, `${id}.json`), 'utf8')).toBe(updated)
      expect(await readFile(archivePath(id), 'utf8')).toBe(old)
    } finally {
      revokeGrantedPath(directory)
    }
  })
})
