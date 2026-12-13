import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openSites } from '../../electron/services/publication-ledger'
import { pullRange, type Catalog } from '../shared/publication-pull'

const roots: string[] = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'nf-pull-'))
  roots.push(root)
  return join(root, 'sites.db')
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const catalog: Catalog = {
  book: { key: 'A', address: 'https://example.org/', title: '书', author: '甲', work: '分类',
    binding: { kind: 'wordpress', category: 7, account: 3 } },
  page: 11, pages: 11,
  chapters: Array.from({ length: 1001 }, (_, i) => ({ id: String(i), title: '章', updated: '1', available: true, chapter: i + 1 })),
}
const body = { raw: '<p>渡口</p>', clean: '渡口' }

it('千章任务中断后从已提交的下一批恢复，旧任务不能覆盖游标，取消保留离线章', () => {
  const file = fixture()
  let ledger = openSites(file, 'owner')
  const task = ledger.shelf.start(catalog, catalog.chapters.map(c => c.id))
  ledger.shelf.append(task, Array(20).fill(body), 10)
  ledger.close()
  ledger = openSites(file, 'owner')
  expect(ledger.shelf.job(task.id).cursor).toBe(20)
  expect(() => ledger.shelf.append(task, [body], 11)).toThrow('stale')
  ledger.shelf.discard(task.id)
  const { jobs, versions } = ledger.shelf.list()
  expect(jobs).toEqual([])
  expect(versions).toHaveLength(20)
  expect(ledger.shelf.read(versions[0].rawHash)).toBe(body.raw)
  expect(ledger.shelf.read(versions[0].hash)).toBe(body.clean)
  expect(pullRange(catalog, ledger.shelf.list(), 19, 22, true).map(c => c.chapter)).toEqual([21, 22])
  ledger.close()
})

it('相同内容去重，多站点同章隔离，缺项保留历史，拒绝篡改和非散列路径', () => {
  const file = fixture()
  const ledger = openSites(file, 'owner')
  const s = ledger.shelf
  for (const key of ['A', 'A', 'B']) {
    const task = s.start({ ...catalog, book: { ...catalog.book, key } }, ['0'])
    s.append(task, [body], Date.now())
  }
  s.append(s.start(catalog, ['0']), [{ raw: '新版', clean: '新版' }], Date.now())
  s.reconcile({ ...catalog, chapters: [] })
  const { versions } = s.list()
  expect(versions).toHaveLength(3)
  expect(versions.filter(v => v.missing)).toHaveLength(2)
  expect(() => s.read('../sites.db')).toThrow()
  writeFileSync(join(file, '..', 'sources', versions[0].hash), '已篡改')
  expect(() => s.read(versions[0].hash)).toThrow('corrupt')
  ledger.close()
})

it('v1 原子升级，批次部分失败不推进游标，手动章号保持不变', () => {
  const file = fixture()
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE owner(id TEXT); INSERT INTO owner VALUES ('book'); CREATE TABLE manual(chapter INTEGER); INSERT INTO manual VALUES (8); PRAGMA user_version=1")
  db.close()
  const ledger = openSites(file, 'book')
  const task = ledger.shelf.start(catalog, ['0', '1'])
  expect(() => ledger.shelf.append(task, [body, { raw: '', clean: '' }], 1)).toThrow()
  expect(ledger.shelf.list().versions).toEqual([])
  expect(ledger.shelf.job(task.id).cursor).toBe(0)
  ledger.close()
  const check = new DatabaseSync(file, { readOnly: true })
  expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
  expect(check.prepare('SELECT chapter FROM manual').get()?.chapter).toBe(8)
  check.close()
})

it('断线重启后保留逐章状态，已成功的章节不能重复认领', () => {
  const path = fixture()
  let db = openSites(path, 'book')
  const first = { id: 'a', chapter: 1, target: 'site', action: 'draft', title: '首章',
    revision: 'v1', hash: 'hash', state: 'queued', at: 0 } as const
  const second = { ...first, chapter: 2, id: 'b' }
  db.outbox.queue([first, second])
  expect(db.outbox.claim(first, false)).toBe(true)
  db.outbox.append({ ...first, state: 'draft', remote: 42 })
  expect(db.outbox.claim(second, false)).toBe(true)
  db.close()
  db = openSites(path, 'book')
  try {
    db.outbox.queue([first, second])
    expect(db.outbox.claim(first, true)).toBe(false)
    expect(db.outbox.latest('a')?.remote).toBe(42)
    expect(() => db.outbox.claim(second, false)).toThrow('check')
    expect(db.outbox.claim(second, true)).toBe(true)
    db.outbox.append({ ...second, state: 'returned', feedback: '修改结尾' })
    expect(db.outbox.claim(second, true)).toBe(false)
    expect(db.outbox.history()[0].feedback).toBe('修改结尾')
  } finally { db.close() }
})
