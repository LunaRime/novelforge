import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { importLegacyArchive } from '../../electron/agent-context/archive-migration'
import { openConversationRepository } from '../../electron/agent-context/conversation-repository'
import { AGENT_RESULT_URI_PREFIX } from '../shared/agent-result-reference'
import { computePrefixFingerprint } from '../shared/agent-record-fingerprint'

const conversationId = 'pilot-chat'
const messages = [
  { id: 'old-id', role: 'user', content: '旧消息一', createdAt: 1 },
  { id: 'old-id', role: 'assistant', content: '旧消息二', createdAt: 2 },
]

function withFixture(action: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'nf-pilot-'))
  try { action(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

function fixture(root: string, visible: unknown[]) {
  const oldDir = join(root, 'legacy')
  const dbDir = join(root, 'ledger')
  mkdirSync(oldDir)
  const view = { id: conversationId, title: '旧会话', projectPath: join(root, 'project-a'), messages: visible, updatedAt: 4 }
  const archive = JSON.stringify(view)
  writeFileSync(join(oldDir, `${conversationId}.json`), archive)
  const repo = openConversationRepository(dbDir)
  importLegacyArchive(repo, { directory: oldDir, id: conversationId, resolveProject: path => path === view.projectPath ? 'project-a' : null })
  return { repo, dbDir, archive, view }
}

describe('会话账本试点', () => {
  it('导入先保留旧档，显式启用后可跨连接读取逐字节投影并区分重复 ID', () => withFixture(root => {
    const oldDir = join(root, 'legacy')
    const dbDir = join(root, 'ledger')
    mkdirSync(oldDir)
    const archive = JSON.stringify({ id: conversationId, title: '旧会话', messages, updatedAt: 2 }, null, 2)
    const file = join(oldDir, `${conversationId}.json`)
    writeFileSync(file, archive)
    const repo = openConversationRepository(dbDir)
    try {
      const imported = importLegacyArchive(repo, { directory: oldDir, id: conversationId })
      expect(imported.status).toBe('imported')
      expect(repo.readPilot(conversationId)).toEqual({ status: 'legacy' })
      expect(repo.activatePilot(conversationId, archive, null).status).toBe('active')
      expect(repo.activatePilot(conversationId, archive, null).status).toBe('active')
      expect(readFileSync(file, 'utf8')).toBe(archive)
    } finally { repo.close() }
    const reopened = openConversationRepository(dbDir)
    try {
      const loaded = reopened.readPilot(conversationId)
      expect(loaded).toMatchObject({ status: 'active', archive, originals: null })
      if (loaded.status !== 'active') throw new Error('试点未启用')
      expect(reopened.readEvents(loaded.source)?.map(event => [event.seq, event.payload])).toEqual(
        messages.map((message, i) => [i + 1, { kind: 'inline', text: JSON.stringify(message) }]),
      )
    } finally { reopened.close() }
  }))

  it('两连接只提交匹配当前版本的变更，重试返回原回执并拒绝复用操作号的异内容', () => withFixture(root => {
    const oldDir = join(root, 'legacy')
    mkdirSync(oldDir)
    const archive = (text: string) => JSON.stringify({ id: conversationId, title: '旧会话', messages: [
      messages[0], { ...messages[1], content: text },
    ], updatedAt: 2 })
    writeFileSync(join(oldDir, `${conversationId}.json`), archive('旧消息二'))
    const repo = openConversationRepository(join(root, 'ledger'))
    const second = openConversationRepository(join(root, 'ledger'))
    try {
      importLegacyArchive(repo, { directory: oldDir, id: conversationId })
      const active = repo.activatePilot(conversationId, archive('旧消息二'), null)
      if (active.status !== 'active') throw new Error('试点未启用')
      const write = { source: active.source, operationId: 'edit-1', archive: archive('新正文') }
      const outcome = repo.writePilot(write)
      expect(outcome).toMatchObject({ status: 'saved', source: { revision: active.source.revision + 1 } })
      expect(second.writePilot(write)).toEqual(outcome)
      expect(second.writePilot({ ...write, archive: archive('另一个正文') })).toEqual({ status: 'conflict' })
      expect(second.writePilot({ ...write, operationId: 'edit-2' })).toEqual({ status: 'conflict' })
      expect(repo.readPilot(conversationId)).toMatchObject({ status: 'active', archive: write.archive })
    } finally { second.close(); repo.close() }
  }))

  it('启用旧档时和账本入口一并接收有原文的事实候选，排除分叉复制和缺失原文', () => withFixture(root => {
    const oldDir = join(root, 'legacy')
    const dbDir = join(root, 'ledger')
    const projectPath = join(root, 'project-a')
    mkdirSync(oldDir)
    const original = { ...messages[1], artifacts: [{ path: '/project/note.md', id: '/project/note.md', type: 'document.changed' }] }
    const candidate = { conversationId, originalHash: computePrefixFingerprint(JSON.stringify([original])), facts: ['候选线索', '候选线索'] }
    const archive = JSON.stringify({ id: conversationId, title: '旧会话', projectPath, messages: [messages[1]], compressed: [
      { batch: 1, original: [original], summary: '有原文', pendingExperience: candidate },
      { batch: 2, original: [], summary: '缺原文', pendingExperience: candidate },
      { batch: 3, original: [original], summary: '来自分叉', pendingExperience: { ...candidate, conversationId: 'other' } },
      { batch: 4, original: [{ ...original, content: '原文已被改动' }], summary: '过期候选', pendingExperience: candidate },
    ] })
    const sourceFile = join(oldDir, `${conversationId}.json`)
    writeFileSync(sourceFile, archive)
    const repo = openConversationRepository(dbDir)
    const probe = new DatabaseSync(join(dbDir, 'sessions.db'))
    try {
      expect(importLegacyArchive(repo, { directory: oldDir, id: conversationId,
        resolveProject: source => source === projectPath ? 'project-a' : null })).toMatchObject({ status: 'imported' })
      probe.exec(`CREATE TRIGGER fail_legacy_outbox BEFORE INSERT ON conversation_experience_outbox
        BEGIN SELECT RAISE(ABORT, '候选提交中断'); END;`)
      expect(() => repo.activatePilot(conversationId, archive, null)).toThrow('候选提交中断')
      expect(repo.readPilot(conversationId)).toEqual({ status: 'legacy' })
      probe.exec('DROP TRIGGER fail_legacy_outbox')
      const active = repo.activatePilot(conversationId, archive, null)
      expect(active).toMatchObject({ status: 'active', source: { projectId: 'project-a' } })
      if (active.status !== 'active') throw new Error('试点未启用')
      expect(JSON.parse(active.archive).compressed.every((batch: object) => !('pendingExperience' in batch))).toBe(true)
      expect(repo.activatePilot(conversationId, archive, null).status).toBe('active')
      expect(probe.prepare('SELECT checkpoint_id, project_id, facts_json FROM conversation_experience_outbox').all()).toEqual([
        { checkpoint_id: 'legacy:1', project_id: 'project-a', facts_json: '["候选线索"]' },
      ])
      expect(readFileSync(sourceFile, 'utf8')).toBe(archive)
    } finally { probe.close(); repo.close() }
  }))

  it('检查点、原文、摘要、统计和经验候选同时提交；失败可重试并支持逐级恢复', () => withFixture(root => {
    const tail = { id: 'tail', role: 'user', content: '后续消息', createdAt: 3 }
    const { repo, dbDir, archive, view } = fixture(root, [...messages, tail])
    const probe = new DatabaseSync(join(dbDir, 'sessions.db'))
    try {
      const active = repo.activatePilot(conversationId, archive, null)
      if (active.status !== 'active') throw new Error('试点未启用')
      const firstBatch = { batch: 1, original: [], originalCount: 1, summary: '第一份摘要', beforeTokens: 24, afterTokens: 12 }
      const secondBatch = { batch: 2, original: [], originalCount: 1, summary: '第二份摘要' }
      const first = {
        source: active.source, operationId: 'compact-1',
        archive: JSON.stringify({ ...view, messages: [messages[1], tail], compressed: [firstBatch], rollingSummary: firstBatch.summary }),
        originals: JSON.stringify({ version: 1, batches: { 1: [messages[0]] } }),
        checkpoint: { id: 'first', batch: 1, summary: firstBatch.summary, facts: ['作品线索', '作品线索'] },
      }
      const corrupted = { ...first, originals: JSON.stringify({ version: 1, batches: { 1: [{ ...messages[0], content: '替换原文' }] } }) }
      expect(repo.writePilot(corrupted)).toEqual({ status: 'invalid' })
      probe.exec(`CREATE TRIGGER simulate_outbox_failure BEFORE INSERT ON conversation_experience_outbox
        BEGIN SELECT RAISE(ABORT, 'outbox failed'); END;`)
      expect(() => repo.writePilot(first)).toThrow('outbox failed')
      expect(repo.readPilot(conversationId)).toMatchObject({ status: 'active', source: active.source, archive, originals: null })
      expect(repo.readActiveCheckpoint(active.source)).toBeNull()
      probe.exec('DROP TRIGGER simulate_outbox_failure')
      const saved = repo.writePilot(first)
      if (saved.status !== 'saved') throw new Error('压缩提交失败')
      expect(repo.writePilot(first)).toEqual(saved)
      expect(probe.prepare('SELECT facts_json FROM conversation_experience_outbox').get()).toMatchObject({ facts_json: '["作品线索"]' })
      expect(repo.readPilot(conversationId)).toMatchObject({ archive: first.archive, originals: first.originals })
      const independentFirst = JSON.stringify([messages[0]])
      const firstHash = createHash('sha256').update(independentFirst).digest('hex')
      const damaged = join(dbDir, 'blobs', `${firstHash}.bin`)
      writeFileSync(damaged, '损坏的独立批次')
      expect(repo.readPilot(conversationId)).toMatchObject({ originals: first.originals })
      const next = repo.writePilot({
        source: saved.source, operationId: 'compact-2',
        archive: JSON.stringify({ ...view, messages: [tail], compressed: [firstBatch, secondBatch], rollingSummary: secondBatch.summary }),
        originals: JSON.stringify({ version: 1, batches: { 1: [messages[0]], 2: [messages[1]] } }),
        checkpoint: { id: 'second', batch: 2, summary: secondBatch.summary, facts: [] },
      })
      expect(next.status).toBe('saved')
      expect(readFileSync(damaged, 'utf8')).toBe(independentFirst)
      const savedDamage = readdirSync(join(dbDir, 'blobs')).find(name => name.startsWith(`.corrupt-${firstHash}-`))
      expect(savedDamage && readFileSync(join(dbDir, 'blobs', savedDamage), 'utf8')).toBe('损坏的独立批次')
      repo.close()
      const restarted = openConversationRepository(dbDir)
      try {
        const lastOriginal = probe.prepare('SELECT event_hash FROM conversation_events WHERE conversation_id = ? AND seq = 3').get(conversationId)!
        const changeEventHash = probe.prepare('UPDATE conversation_events SET event_hash = ? WHERE conversation_id = ? AND seq = 3')
        changeEventHash.run('invalid-hash', conversationId)
        expect(restarted.readPilot(conversationId)).toMatchObject({ status: 'active', recovered: true })
        changeEventHash.run(lastOriginal.event_hash, conversationId)
        const removeSummary = (summary: string) => rmSync(join(dbDir, 'blobs', `${createHash('sha256').update(summary).digest('hex')}.bin`))
        removeSummary(secondBatch.summary)
        const nearest = restarted.readPilot(conversationId)
        expect(nearest).toMatchObject({ status: 'active', recovered: true })
        if (nearest.status !== 'active') throw new Error('较近检查点恢复失败')
        expect(JSON.parse(nearest.archive)).toMatchObject({ messages: [messages[1], tail], rollingSummary: firstBatch.summary })
        removeSummary(firstBatch.summary)
        const original = restarted.readPilot(conversationId)
        if (original.status !== 'active') throw new Error('完整原文恢复失败')
        expect(JSON.parse(original.archive)).toMatchObject({ messages: [...messages, tail], compressed: [] })
      } finally { restarted.close() }
    } finally { probe.close(); repo.close() }
  }))

  it('合并分卷损坏时从独立批次回读原文，缺少批次时停止恢复', () => withFixture(root => {
    const { repo, dbDir, archive, view } = fixture(root, messages)
    const originals = JSON.stringify({ version: 1, batches: { 1: [messages[0]] } })
    const summary = '可核验的摘要'
    const compacted = JSON.stringify({ ...view, messages: [messages[1]], rollingSummary: summary,
      compressed: [{ batch: 1, original: [], originalCount: 1, summary }] })
    const blobPath = (text: string) => join(dbDir, 'blobs', `${createHash('sha256').update(text).digest('hex')}.bin`)
    try {
      const active = repo.activatePilot(conversationId, archive, null)
      if (active.status !== 'active') throw new Error('试点未启用')
      expect(repo.writePilot({ source: active.source, operationId: 'compact-split', archive: compacted,
        originals, checkpoint: { id: 'split', batch: 1, summary, facts: [] } })).toMatchObject({ status: 'saved' })
    } finally { repo.close() }

    // 合并文件不可用时仍可展开原文，原始字节和工具回执字段由分卷哈希约束。
    writeFileSync(blobPath(originals), '{损坏分卷')
    const restarted = openConversationRepository(dbDir)
    try {
      const recovered = restarted.readPilot(conversationId)
      expect(recovered).toMatchObject({ status: 'active', archive: compacted, originals })
      if (recovered.status !== 'active') throw new Error('分卷未恢复')
      const fork = { childId: 'recovered-child', source: recovered.source, operationId: 'fork-recovered', through: null, title: '恢复后分叉' }
      const child = restarted.forkPilot(fork)
      expect(child).toMatchObject({ status: 'active', originals })
      expect(restarted.forkPilot(fork)).toEqual(child)
      expect(readFileSync(blobPath(originals), 'utf8')).toBe('{损坏分卷')
      rmSync(blobPath(JSON.stringify([messages[0]])))
      expect(restarted.readPilot(conversationId)).toEqual({ status: 'unavailable' })
    } finally { restarted.close() }
  }))

  it('分叉只传递已核验且可达的回执，重启后读取按作品隔离并拒绝损坏内容', () => withFixture(root => {
    const result = (name: string) => {
      const bytes = Buffer.from(name)
      const hash = createHash('sha256').update(bytes).digest('hex')
      return { hash, bytes, uri: `${AGENT_RESULT_URI_PREFIX}${hash}` }
    }
    const [first, late, broken] = ['先执行', '后执行', '损坏'].map(result)
    const call = ({ uri }: typeof first) => ({ id: uri, status: 'completed', resultReference: { uri, conversationId } })
    const { repo, dbDir, archive } = fixture(root, [messages[0], { ...messages[1], toolCalls: [call(first), call(broken)] },
      { id: 'later', role: 'assistant', content: '后续', toolCalls: [call(late)] }])
    try {
      const active = repo.activatePilot(conversationId, archive, null, reference =>
        'uri' in reference ? [first, late].find(item => item.uri === reference.uri)?.bytes ?? null : null)
      if (active.status !== 'active') throw new Error('试点未启用')
      expect(active.source.projectId).toBe('project-a')
      const childId = 'pilot-child'
      const request = { childId, source: active.source, operationId: 'fork-1', through: 1, title: '分叉' }
      const fork = repo.forkPilot(request)
      const replay = repo.forkPilot(request)
      expect(replay).toEqual(fork)
      expect(repo.forkPilot({ ...request, through: 2 })).toEqual({ status: 'unavailable' })
      if (fork.status !== 'active') throw new Error('分叉失败')
      expect(JSON.parse(fork.archive).messages[1].toolCalls[0].resultReference).toEqual({ uri: first.uri, conversationId: childId })
      expect(repo.readPilotToolResult(childId, active.source.projectId, late.hash)).toBeUndefined()
      expect(repo.readPilotToolResult(conversationId, active.source.projectId, broken.hash)).toBeNull()
      expect(repo.writePilot({ source: fork.source, operationId: 'child-edit', archive: fork.archive }).status).toBe('saved')
      expect(repo.forkPilot(request)).toEqual(fork)
      repo.close()
      const restarted = openConversationRepository(dbDir)
      try {
        expect(restarted.readPilotToolResult(childId, 'other-project', first.hash)).toBeNull()
        expect(restarted.readPilotToolResult(childId, active.source.projectId, first.hash)).toEqual(first.bytes)
        writeFileSync(join(dbDir, 'blobs', `${first.hash}.bin`), '已损坏')
        expect(restarted.readPilotToolResult(childId, active.source.projectId, first.hash)).toBeNull()
      } finally { restarted.close() }
    } finally { repo.close() }
  }))
})
