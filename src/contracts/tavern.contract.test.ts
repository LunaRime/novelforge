import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { openTavern } from '../../electron/services/tavern-ledger'

const setup = { characterUid: 'captain', chapter: 28, place: '渡口', author: '信使', goal: '说服船主', budget: 2, conversationId: 'chat' }
const context = { name: '船主', tone: [], evidence: '', sourceHash: 'a' }
const say = { type: 'send', kind: 'speech', text: '开船吗？', modelId: 'model' } as const
const root = mkdtempSync(join(tmpdir(), 'nf-tavern-'))
const path = join(root, 'tavern.db')
afterEach(() => rmSync(path, { force: true }))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('酒馆独立账本', () => {
  it('中断重开、改名重试、旧任务迟到和重复回执只保留一组台词', () => {
    const db = openTavern(path, 'book')
    const { id } = db.commit({ type: 'create', setup }, context)
    const first = db.commit({ ...say, id, revision: 0 }, context)
    db.close()
    expect(() => openTavern(path, 'another')).toThrow()
    const next = openTavern(path, 'book')
    try {
      expect(next.read(id)).toEqual(first)
      expect(next.list()[0]).toMatchObject({ id, name: '船主' })
      expect(() => next.commit({ ...say, id, revision: 1 }, context)).toThrow()
      const renamed = { ...context, name: '老周', sourceHash: 'b' }
      const retry = next.commit({ type: 'retry', id, revision: 1, modelId: 'other' }, renamed)
      expect(retry).toMatchObject({ characterUid: 'captain', conversationId: 'chat', calls: 2, name: '老周' })
      expect(retry.turns[0].id).toBe(first.turns[0].id)
      const answer = { type: 'answer', id, revision: 2, taskId: retry.turns[0].taskId!, reply: '不行。' } as const
      expect(() => next.commit({ ...answer, taskId: first.turns[0].taskId! }, renamed)).toThrow()
      expect(() => next.commit(answer, context)).toThrow()
      const done = next.commit(answer, renamed)
      expect(done.turns).toMatchObject([{ speaker: '老周', reply: '不行。', status: 'answered' }])
      expect(() => next.commit(answer, renamed)).toThrow()
      expect(() => next.commit({ ...say, id, revision: 3 }, renamed)).toThrow()
      expect(next.read(id)).toEqual(done)
      next.commit({ ...say, id, revision: 3, modelId: null })
      next.commit({ type: 'close', id, revision: 4 })
      expect(() => next.commit({ ...say, id, revision: 5, modelId: null })).toThrow()
    } finally { next.close() }
  })

  it('非法开桌、错误水位和放弃后迟到的回复均不改写记录', () => {
    const db = openTavern(path, 'book')
    try {
      expect(() => db.commit({ type: 'create', setup: { ...setup, chapter: 0 } }, context)).toThrow()
      expect(db.list()).toEqual([])
      const { id } = db.commit({ type: 'create', setup }, context)
      const first = db.commit({ ...say, id, revision: 0 }, context)
      expect(() => db.commit({ type: 'skip', id, revision: 0 })).toThrow()
      const skipped = db.commit({ type: 'skip', id, revision: 1 })
      expect(() => db.commit({ type: 'answer', id, revision: 2, taskId: first.turns[0].taskId!, reply: '迟到' }, context)).toThrow()
      expect(db.read(id)).toEqual(skipped)
    } finally { db.close() }
  })

  it('建表失败回滚，拒绝打开未来版本', () => {
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE turns(id TEXT)')
    db.close()
    expect(() => openTavern(path, 'book')).toThrow()
    const check = new DatabaseSync(path)
    expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
    expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name='owner'").get()).toBeUndefined()
    check.exec('PRAGMA user_version = 2')
    check.close()
    expect(() => openTavern(path, 'book')).toThrow()
  })
})
