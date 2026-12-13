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
    check.exec('PRAGMA user_version = 3')
    check.close()
    expect(() => openTavern(path, 'book')).toThrow()
  })
})

it('渡口群戏按席位落盘，第二人中断重开不重复第一人，离场后禁止点名', () => {
  let db = openTavern(path, 'book')
  const guard = { ...context, uid: 'guard', name: '护卫', sourceHash: 'b' }
  try {
    const { id } = db.commit({ type: 'create', setup: { ...setup, guests: ['guard', 'porter'], budget: 5 } }, context)
    const batch = db.commit({ ...say, id, revision: 0, everyone: true }, context)
    const first = db.commit({ type: 'answer', id, revision: 1, taskId: batch.turns[0].taskId!, reply: '等一等' }, context)
    expect(first.turns[1]).toMatchObject({ responder: 'guard', status: 'pending', taskId: null })
    db.close()
    db = openTavern(path, 'book')
    expect(db.read(id)).toEqual(first)
    const second = db.commit({ type: 'retry', id, revision: 2, modelId: 'small' }, guard)
    const third = db.commit({ type: 'answer', id, revision: 3, taskId: second.turns[1].taskId!, reply: '怎么了' }, guard)
    expect(third.turns.map(turn => turn.reply)).toEqual(['等一等', '怎么了', null])
    expect(third.turns[2].responder).toBe('porter')
    db.commit({ type: 'skip', id, revision: 4 })
    const left = db.commit({ type: 'leave', uid: 'guard', id, revision: 5 })
    expect(() => db.commit({ ...say, id, revision: 6, target: 'guard' }, guard)).toThrow()
    const branch = db.commit({ type: 'fork', id, revision: 6, eventId: first.turns[1].id })
    expect(branch.parentBranchId).toBe(id)
    expect(branch.turns).toHaveLength(2)
    expect(db.read(id)).toEqual(left)
    db.commit({ ...say, id: branch.id, revision: 0, target: 'guard', whisper: true }, guard)
    expect(db.read(id).calls).toBe(3)
    const regen = db.commit({ type: 'fork', id, revision: 6, eventId: first.turns[0].id, regenerate: true })
    expect(regen.turns).toMatchObject([{ status: 'pending', reply: null, taskId: null }])
    expect(db.read(id).turns[0].reply).toBe('等一等')
  } finally { db.close() }
})

it('拒绝超员、重复席位、越权私语和预算不足的整组请求', () => {
  const db = openTavern(path, 'book')
  try {
    for (const guests of [['captain'], ['a', 'a'], ['a', 'b', 'c']]) {
      expect(() => db.commit({ type: 'create', setup: { ...setup, guests } }, context)).toThrow()
    }
    const table = db.commit({ type: 'create', setup: { ...setup, guests: ['guard'], budget: 1 } }, context)
    for (const options of [{ everyone: true }, { whisper: true }, { target: 'guard', whisper: true }]) {
      expect(() => db.commit({ ...say, ...options, id: table.id, revision: 0 }, context)).toThrow()
    }
    expect(db.read(table.id)).toEqual(table)
  } finally { db.close() }
})

it('旧桌只读不迁移，首次写入保留原文并原子升级至 v2', () => {
  const old = new DatabaseSync(path)
  old.exec(`CREATE TABLE owner(project TEXT); INSERT INTO owner VALUES('book');
    CREATE TABLE tables(id TEXT PRIMARY KEY, characterUid TEXT, name TEXT, calls INTEGER, closed INTEGER, revision INTEGER, updated INTEGER);
    CREATE TABLE turns(tableId TEXT,seq INTEGER,id TEXT,kind TEXT,text TEXT,status TEXT);
    INSERT INTO tables VALUES('old','captain','船主',0,0,1,0);
    INSERT INTO turns VALUES('old',1,'line','speech','旧话','skipped'); PRAGMA user_version=1`)
  old.close()
  const reader = openTavern(path, 'book', true)
  expect(reader.read('old').turns[0].text).toBe('旧话')
  reader.close()
  const check = new DatabaseSync(path)
  expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
  check.close()
  const next = openTavern(path, 'book')
  expect(next.commit({ type: 'close', id: 'old', revision: 1 }).turns[0]).toMatchObject({ text: '旧话', responder: 'captain', privateTo: null })
  next.close()
  const again = openTavern(path, 'book')
  expect(again.read('old').closed).toBe(true)
  again.close()
})
