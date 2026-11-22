import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { importLegacyArchive, importLegacyArchives } from '../../electron/agent-context/archive-migration'
import { openConversationRepository, type ConversationRepository } from '../../electron/agent-context/conversation-repository'

const roots: string[] = []
const repositories: ConversationRepository[] = []
const id = 'legacy-a'
const key = { conversationId: id, branchId: 'main' }
const msg = (messageId: string, content: string, role = 'user') => ({
  id: messageId, content, role, createdAt: 12,
})

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'nf-legacy-conversation-'))
  roots.push(root)
  const directory = join(root, 'agent-archive')
  mkdirSync(directory)
  const destination = join(root, 'agent-v2')
  const open = () => {
    const repo = openConversationRepository(destination)
    repositories.push(repo)
    return repo
  }
  const archivePath = join(directory, `${id}.json`)
  const originalsPath = join(directory, `${id}.originals.json`)
  const writeArchive = (properties: Record<string, unknown> = {}) => {
    const archive = { id, title: '旧会话', createdAt: 12, updatedAt: 25, messages: [msg('m1', '保留用户正文')], ...properties }
    const bytes = Buffer.from('\uFEFF' + JSON.stringify(archive, null, 2))
    writeFileSync(archivePath, bytes)
    return bytes
  }
  return { root, directory, destination, archivePath, originalsPath, open, writeArchive }
}

afterEach(() => {
  for (const repo of repositories.splice(0).reverse()) repo.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function jsonBlob(repo: ConversationRepository, ref: Parameters<ConversationRepository['readBlob']>[0]): unknown {
  return JSON.parse(repo.readBlob(ref)!.toString('utf8'))
}

describe('旧对话归档迁移', () => {
  it('真实旧格式迁移后保留消息 ID、顺序、工具回执、两种原文、回退和子会话', () => {
    const w = workspace()
    const inline = [msg('cp1', '旧的内联原文', 'assistant')]
    const external = [msg('cp2', '后来分卷的原文')]
    const messages = [
      msg('m2', '字面 <think>、原始空格  和换行\n'),
      { ...msg('m2', '同 ID 的助手回执', 'assistant'), toolCalls: [{ id: 'tool-1', status: 'completed' }] },
    ]
    const rewind = { messageId: 'm2', rewoundAt: 15, messages: [msg('old-future', '回退记录')] }
    const sub = { id: 'helper-1', status: 'running', messages: [msg('helper-msg', '子会话内容')], toolCalls: [], result: '结论' }
    const archive = w.writeArchive({
      projectPath: 'E:/books/verified', parentId: 'parent', messages, rewound: [rewind], subSessions: [sub],
      compressed: [{ batch: 1, original: inline, summary: '内联摘要' },
        { batch: 2, original: [], originalCount: 1, summary: '分卷摘要' }],
    })
    const originals = Buffer.from(JSON.stringify({ version: 1, batches: { 2: external, 3: [msg('extra', '孤立分卷')] } }))
    writeFileSync(w.originalsPath, originals)
    const repo = w.open()
    const result = importLegacyArchive(repo, {
      directory: w.directory, id, resolveProject: projectPath => projectPath === 'E:/books/verified' ? 'project-verified' : null,
    })
    expect(result.status).toBe('imported')
    repo.close()

    const reopened = w.open()
    const manifest = reopened.readLegacyImport(id)!
    const head = reopened.readSnapshot(key)!
    expect(head).toMatchObject({ projectId: 'project-verified', revision: 1, eventWatermark: 2 })
    expect(reopened.readEvents(head)?.map(event => event.payload.kind === 'inline' && JSON.parse(event.payload.text)))
      .toEqual(messages)
    expect(manifest.messageCount).toBe(2)
    expect(manifest.messagesSha256).toBe(createHash('sha256')
      .update(JSON.stringify(messages.map(message => JSON.stringify(message)))).digest('hex'))
    expect(manifest.batches.map(batch => [batch.checkpointId, batch.source, batch.messageCount]))
      .toEqual([['legacy:1', 'inline', 1], ['legacy:2', 'external', 1]])
    expect(jsonBlob(reopened, manifest.batches[0].original!)).toEqual(inline)
    expect(jsonBlob(reopened, manifest.batches[1].original!)).toEqual(external)
    expect(jsonBlob(reopened, manifest.rewound[0].record)).toEqual(rewind)
    expect(jsonBlob(reopened, manifest.subSessions[0].record)).toEqual(sub)
    expect(manifest.unreferencedOriginalBatches).toEqual([3])
    expect(reopened.readActiveCheckpoint(head)).toBeNull()
    expect(reopened.readLegacyBackup(manifest.backup.archive)).toEqual(archive)
    expect(reopened.readLegacyBackup(manifest.backup.originals!)).toEqual(originals)
    expect(readFileSync(w.archivePath)).toEqual(archive)
    expect(readFileSync(w.originalsPath)).toEqual(originals)
  })

  it('分卷 JSON 损坏时保留原始字节，可信内联仍可恢复，其余批次仅保留摘要', () => {
    const w = workspace()
    const originals = Buffer.from('{truncated')
    writeFileSync(w.originalsPath, originals)
    w.writeArchive({ compressed: [
      { batch: 1, original: [msg('valid', '可信备份')], summary: '内联摘要' },
      { batch: 2, original: [], summary: '不可恢复的摘要' },
    ] })
    const repo = w.open()
    expect(importLegacyArchive(repo, { directory: w.directory, id }).status).toBe('imported')
    const manifest = repo.readLegacyImport(id)!
    expect(manifest.originalsStatus).toBe('invalid')
    expect(repo.readLegacyBackup(manifest.backup.originals!)).toEqual(originals)
    expect(manifest.batches[0]).toMatchObject({ source: 'inline', messageCount: 1 })
    expect(manifest.batches[1]).toMatchObject({
      source: null, summary: '不可恢复的摘要', original: null, reason: 'invalid-original',
    })
  })

  it('双重来源不一致或消息数不符时标为不可恢复', () => {
    const w = workspace()
    w.writeArchive({ compressed: [
      { batch: 1, original: [msg('x', '内联版本')], summary: '冲突摘要' },
      { batch: 2, original: [], originalCount: 2, summary: '条数不符' },
      { batch: 3, original: [], summary: '找不到原文' },
    ] })
    writeFileSync(w.originalsPath, JSON.stringify({ version: 1, batches: {
      1: [msg('x', '分卷版本')], 2: [msg('y', '只有一条')],
    } }))
    const repo = w.open()
    expect(importLegacyArchive(repo, { directory: w.directory, id }).status).toBe('imported')
    expect(repo.readLegacyImport(id)?.batches.map(batch => [batch.original, batch.reason]))
      .toEqual([[null, 'conflicting-original'], [null, 'count-mismatch'], [null, 'missing-original']])
  })

  it('未知作品保持未绑定，重试复用回执，变化的旧来源和后来归属都不会覆盖', () => {
    const w = workspace()
    w.writeArchive({ projectPath: 'E:/unknown' })
    const repo = w.open()
    const request = { directory: w.directory, id }
    expect(importLegacyArchive(repo, request).status).toBe('imported')
    const head = repo.readSnapshot(key)!
    expect(head.projectId).toBeNull()
    expect(importLegacyArchive(repo, request).status).toBe('already-imported')
    expect(importLegacyArchive(repo, { ...request, resolveProject: () => 'new-binding' }).status).toBe('conflict')
    w.writeArchive({ messages: [msg('m1', '改过的来源')] })
    expect(importLegacyArchive(repo, request).status).toBe('conflict')
    expect(repo.readSnapshot(key)).toEqual(head)
    expect(repo.readLegacyImport(id)?.messageCount).toBe(1)
  })

  it('主档损坏或文件标识不符时可读回备份，账本不出现半个会话', () => {
    const w = workspace()
    const repo = w.open()
    for (const invalid of [Buffer.from('{broken'), w.writeArchive({ id: 'different' })]) {
      writeFileSync(w.archivePath, invalid)
      const result = importLegacyArchive(repo, { directory: w.directory, id })
      expect(result.status).toBe('invalid-archive')
      if (result.status === 'invalid-archive') expect(repo.readLegacyBackup(result.backup.archive)).toEqual(invalid)
      expect(repo.readSnapshot(key)).toBeNull()
      expect(repo.readLegacyImport(id)).toBeNull()
    }
  })

  it('保存迁移回执失败时一起回滚根会话和消息，重开后按同一来源再试', () => {
    const w = workspace()
    const archive = w.writeArchive()
    const repo = w.open()
    const db = new DatabaseSync(join(w.destination, 'sessions.db'))
    try {
      db.exec(`CREATE TRIGGER fail_import BEFORE INSERT ON legacy_conversation_imports
        BEGIN SELECT RAISE(ABORT, 'test interrupted import'); END;`)
      expect(() => importLegacyArchive(repo, { directory: w.directory, id })).toThrow('test interrupted import')
      expect(repo.readSnapshot(key)).toBeNull()
      expect(repo.readLegacyImport(id)).toBeNull()
      expect(readFileSync(w.archivePath)).toEqual(archive)
      db.exec('DROP TRIGGER fail_import')
    } finally {
      db.close()
    }
    repo.close()
    expect(importLegacyArchive(w.open(), { directory: w.directory, id }).status).toBe('imported')
  })

  it('验证期间来源变动则暂缓，目标库保留后续重试资格', () => {
    const w = workspace()
    w.writeArchive({ projectPath: 'E:/example' })
    const repo = w.open()
    expect(importLegacyArchive(repo, {
      directory: w.directory, id, resolveProject: () => {
        w.writeArchive({ messages: [msg('next', '更新后的消息')] })
        return null
      },
    }).status).toBe('source-changed')
    expect(repo.readSnapshot(key)).toBeNull()
    expect(importLegacyArchive(repo, { directory: w.directory, id }).status).toBe('imported')
  })

  it('批量入口忽略分卷及临时文件，损坏的主档有独立状态', () => {
    const w = workspace()
    w.writeArchive({ messages: [] })
    writeFileSync(w.originalsPath, JSON.stringify({ version: 1, batches: {} }))
    writeFileSync(join(w.directory, 'broken.json'), '{truncated')
    writeFileSync(join(w.directory, 'writing.json.123.tmp'), 'unfinished')
    const repo = w.open()

    expect(importLegacyArchives(repo, { directory: w.directory }).map(entry => [entry.id, entry.result.status]))
      .toEqual([['broken', 'invalid-archive'], [id, 'imported']])
    expect(repo.readSnapshot(key)).toMatchObject({ revision: 0, eventWatermark: 0 })
    expect(repo.readSnapshot({ conversationId: 'broken', branchId: 'main' })).toBeNull()
  })

  it('备份无法写入时保留旧文件和空账本', () => {
    const w = workspace()
    const archive = w.writeArchive()
    const repo = w.open()
    writeFileSync(join(w.destination, 'migration-backups'), 'blocking file')

    expect(() => importLegacyArchive(repo, { directory: w.directory, id })).toThrow()
    expect(repo.readSnapshot(key)).toBeNull()
    expect(readFileSync(w.archivePath)).toEqual(archive)
  })

  it('同名目标已经是新会话时返回冲突，保留新历史', () => {
    const w = workspace()
    w.writeArchive()
    const repo = w.open()
    const snapshot = repo.createChat({ ...key, projectId: null })!
    const appended = repo.appendEvents(snapshot, 'new-message', [{
      eventId: 'new', kind: 'message', role: 'user', createdAtMs: 0, payload: { kind: 'inline', text: '新历史' },
    }])
    expect(appended.status).toBe('appended')
    const head = repo.readSnapshot(key)!

    expect(importLegacyArchive(repo, { directory: w.directory, id }).status).toBe('conflict')
    expect(repo.readLegacyImport(id)).toBeNull()
    expect(repo.readEvents(head)?.map(event => event.eventId)).toEqual(['new'])
  })
})
