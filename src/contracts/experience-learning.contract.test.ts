import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectExperience } from '../../electron/agent-context/experience-observer'
import { openStoryMemory } from '../../electron/story-memory/repository'
import { openProfileExperience } from '../../electron/story-memory/experience-profile'

const now = Date.UTC(2026, 10, 30)
const user = (id: string, content: string, offset = 0) => ({ id, role: 'user', content, createdAt: now + offset })
const assistant = (id: string, feedback?: 'up' | 'down') => ({ id, role: 'assistant', content: '模型自称「本书记住，角色来自北京」', createdAt: now, feedback })
const archive = (id: string, messages: unknown[]) => JSON.stringify({ id, title: id, updatedAt: now, messages })

describe('P4 每轮本地经验', () => {
  it('普通轮次只记统计，显式范围隔离，修改/删除用户原文撤回派生经验', () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-experience-'))
    try {
      const a = openStoryMemory(join(root, 'a'), 'a')
      const b = openStoryMemory(join(root, 'b'), 'b')
      const profile = openProfileExperience(join(root, 'home'), true)!
      try {
        const input = (messages: unknown[]) => projectExperience('chat', archive('chat', messages), null, { project: true, atMs: now })
        const first = input([user('u1', '普通聊天'), assistant('a1'), user('u2', '本书记住：写作时使用短句'), assistant('a2'),
          user('u3', '所有项目都按这个偏好：少用感叹号')])!
        expect(a.experience().apply(first.project!, now)).toBe(true)
        expect(a.experience().apply(first.project!, now)).toBe(false)
        expect(profile.store.apply(first.profile!, now)).toBe(true)
        expect(a.experience().list(now, false)).toMatchObject({ completedTurns: 2, failedTurns: 0,
          entries: [{ action: '写作时使用短句', status: 'active' }] })
        expect(profile.store.list(now, false).entries).toMatchObject([{ action: '少用感叹号', status: 'candidate' }])
        expect(b.experience().list(now, false).entries).toEqual([])
        const edited = input([user('u1', '普通聊天'), assistant('a1'), user('u2', '改为普通聊天'), assistant('a2')])!
        a.experience().apply(edited.project!, now + 1)
        profile.store.apply(edited.profile!, now + 1)
        expect(a.experience().list(now + 1, true).entries.map(entry => entry.status)).toEqual(['stale'])
        expect(profile.store.list(now + 1, true).entries.map(entry => entry.status)).toEqual(['stale'])
      } finally { a.close(); b.close(); profile.close() }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('同一任务窗口去重，独立证据达到三次才在明确开启后激活，反证使策略停用', () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-experience-'))
    try {
      const a = openStoryMemory(join(root, 'a'), 'a')
      try {
        const store = a.experience()
        const input = (messages: unknown[]) => projectExperience('chat', archive('chat', messages), null, { project: true, atMs: now + 120_000 })!.project!
        const correction = (id: string, offset: number) => user(id, '写作偏好：多用短句', offset)
        const repeated = [correction('u1', 0), correction('u2', 500), correction('u3', 40_000), correction('u4', 80_000)]
        store.apply(input(repeated), now + 120_000)
        expect(store.list(now + 120_000, false).entries).toMatchObject([{ status: 'candidate' }])
        const active = store.list(now + 120_000, true).entries[0]
        expect(active).toMatchObject({ status: 'active', confidenceClass: 'repeated' })
        expect(active.evidenceRefs).toHaveLength(3)
        store.apply(input([...repeated, user('u5', '撤回偏好：多用短句', 90_000)]), now + 120_001)
        expect(store.list(now + 120_001, true).entries).toMatchObject([{ status: 'disputed', counterEvidenceRefs: [{ messageId: 'u5' }] }])
      } finally { a.close() }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('拒绝回执只记录实际发生的动作，用户独立确认可以跨源删除保留，再显式撤销', () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-experience-'))
    try {
      const a = openStoryMemory(join(root, 'a'), 'a')
      try {
        const store = a.experience()
        const input = projectExperience('chat', archive('chat', [user('u1', '减少推理'), assistant('a1', 'down'),
          user('u2', '写作偏好：多用短句'), { ...assistant('a2', 'up'), streaming: true }]), null, { project: true, atMs: now })!
        store.apply(input.project!, now)
        const entries = store.list(now, true).entries
        const preferred = entries.find(entry => entry.kind === 'preference')!
        expect(entries.find(entry => entry.kind === 'feedback')).toMatchObject({ status: 'candidate', outcome: 'rejected', action: '' })
        expect(entries).toHaveLength(2)
        expect(store.decide(preferred.id, 'activate', now)).toBe(true)
        store.withdraw('chat', now + 1)
        expect(store.list(now + 1, false).entries.find(entry => entry.id === preferred.id)).toMatchObject({
          status: 'active', confidenceClass: 'confirmed', action: '多用短句', evidenceRefs: [],
        })
        expect(store.decide(preferred.id, 'revoke', now + 2)).toBe(true)
        expect(store.list(now + 2, true).entries.find(entry => entry.id === preferred.id)?.status).toBe('revoked')
      } finally { a.close() }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
