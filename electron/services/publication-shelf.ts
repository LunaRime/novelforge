import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Catalog, PullJob, SourceVersion } from '../../src/shared/publication-pull'

export const digest = (text: string) => createHash('sha256').update(text).digest('hex')
export type SourceText = { raw: string; clean: string }
export type ShelfStore = ReturnType<typeof sourceShelf>

/** 文件名只取正文散列。来源架只按已登记版本回读，不接受外部路径。 */
function files(path: string) {
  const dir = join(dirname(path), 'sources')
  function file(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid-hash')
    const parent = lstatSync(dir, { throwIfNoEntry: false })
    if (parent && !parent.isDirectory()) throw new Error('invalid-source-dir')
    const target = join(dir, hash)
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)) throw new Error('invalid-source')
    return { target, stat }
  }
  function read(hash: string) {
    const { target, stat } = file(hash)
    if (!stat) throw new Error('missing-source')
    const text = readFileSync(target, 'utf8')
    if (digest(text) !== hash) throw new Error('corrupt-source')
    return text
  }
  function put(text: string) {
    const hash = digest(text)
    const { target, stat } = file(hash)
    if (stat) { read(hash); return hash }
    mkdirSync(dir, { recursive: true })
    const temp = join(dir, randomUUID() + '.tmp')
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
    try {
      if (digest(readFileSync(temp, 'utf8')) !== hash) throw new Error('source-write')
      renameSync(temp, target)
    } catch (error) { unlinkSync(temp); throw error }
    return hash
  }
  return { read, put }
}

export function sourceShelf(db: DatabaseSync, path: string, atomic: <T>(fn: () => T) => T) {
  const content = files(path)
  const jobs = () => db.prepare('SELECT data FROM pulls ORDER BY rowid DESC').all().map(r => JSON.parse(String(r.data)) as PullJob)
  const versions = () => db.prepare('SELECT data FROM sources ORDER BY fetched DESC, rowid DESC').all().map(r => JSON.parse(String(r.data)) as SourceVersion)
  function job(id: string) {
    const row = db.prepare('SELECT data FROM pulls WHERE id=?').get(id)
    if (!row) throw new Error('unknown-pull')
    return JSON.parse(String(row.data)) as PullJob
  }
  function version(id: string) {
    const row = db.prepare('SELECT data FROM sources WHERE id=?').get(id)
    if (!row) throw new Error('unknown-source')
    return JSON.parse(String(row.data)) as SourceVersion
  }
  const save = (value: PullJob) => db.prepare('INSERT OR REPLACE INTO pulls VALUES (?,?,?)')
    .run(value.id, value.book.key, JSON.stringify(value))
  const discard = (id: string) => db.prepare('DELETE FROM pulls WHERE id=?').run(id)
  return {
    job, version, discard, read: content.read,
    list: () => ({ jobs: jobs(), versions: versions() }),
    forgetSubscription(id: string) {
      for (const item of jobs()) if (item.book.binding.kind === 'atom' && item.book.binding.subscription === id) discard(item.id)
    },
    /** 完整自有分类目录才能判断远端缺项。Atom 可能截短，只使用订阅的待核实标记。 */
    reconcile(catalog: Catalog) {
      if (catalog.page !== catalog.pages || catalog.book.binding.kind !== 'wordpress') return
      const ids = new Set(catalog.chapters.map(c => c.id))
      atomic(() => {
        const update = db.prepare('UPDATE sources SET data=? WHERE id=?')
        for (const row of versions()) {
          if (row.book.key !== catalog.book.key) continue
          const missing = !ids.has(row.entry.id)
          if (!!row.missing !== missing) update.run(JSON.stringify({ ...row, missing }), row.id)
        }
      })
    },
    start(catalog: Catalog, ids: string[]) {
      const chosen = new Set(ids)
      const chapters = catalog.chapters.filter(entry => entry.available && chosen.has(entry.id))
      if (catalog.page !== catalog.pages || !ids.length || ids.length !== chapters.length) throw new Error('invalid-selection')
      const item: PullJob = { id: randomUUID(), book: catalog.book, chapters, cursor: 0, approvedAt: Date.now() }
      save(item)
      return item
    },
    delay(id: string, until: number) {
      const item = job(id)
      save({ ...item, retryAt: Math.max(item.retryAt ?? 0, until) })
    },
    /** 文件先校验，再把整批版本与下一游标原子提交。重试不会生成重复有效版本。 */
    append(before: PullJob, texts: SourceText[], fetched: number) {
      return atomic(() => {
        const item = job(before.id)
        if (item.cursor !== before.cursor || !texts.length || item.cursor + texts.length > item.chapters.length) throw new Error('stale-pull')
        const { book, approvedAt } = item
        const insert = db.prepare('INSERT INTO sources VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET fetched=excluded.fetched,data=excluded.data')
        for (const { raw, clean } of texts) {
          if (!raw || !clean.trim()) throw new Error('empty-source')
          const entry = item.chapters[item.cursor++]
          const rawHash = content.put(raw)
          const hash = content.put(clean)
          const id = digest(JSON.stringify([book.key, entry.id, hash]))
          const row: SourceVersion = { id, book, entry, rawHash, hash, fetched, approvedAt }
          insert.run(id, book.key, fetched, JSON.stringify(row))
        }
        if (item.cursor === item.chapters.length) { discard(item.id); return undefined }
        delete item.retryAt
        save(item)
        return item
      })
    },
  }
}
