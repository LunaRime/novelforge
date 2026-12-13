import { digest, sourceShelf } from './publication-shelf'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { PublicationEntry } from '../repositories/publication-repository'
import type { SiteSnapshot, Subscription } from '../../src/shared/publication-sites'

export type SiteState = Subscription & { etag?: string; modified?: string; failures: number; revision: number }
export const interval = 30 * 60_000
import { submissionLedger } from './publication-outbox'
export { digest }

/** 作品库继续负责手动导入和审计。独立库只同步 manual 映射及散列，不再复制整部正文。 */
export function openSites(path: string, owner: string) {
  const db = new DatabaseSync(path)
  function atomic<T>(work: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    atomic(() => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version
      if (version === 0) {
        db.exec(`CREATE TABLE owner(id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE manual(chapter INTEGER PRIMARY KEY, hash TEXT NOT NULL) STRICT;
          CREATE TABLE sites(id TEXT PRIMARY KEY, address TEXT UNIQUE NOT NULL, state TEXT NOT NULL) STRICT;
          CREATE TABLE seen(site TEXT, version TEXT, PRIMARY KEY(site,version)) STRICT;
          PRAGMA user_version=1`)
        db.prepare('INSERT INTO owner VALUES (?)').run(owner)
      } else if ((version !== 1 && version !== 2 && version !== 3) || !db.prepare('SELECT 1 FROM owner WHERE id=?').get(owner)) throw new Error('identity')
      // 旧库保留订阅和手动映射。独立来源版本在解绑后仍可离线阅读。
      if (version === 0 || version === 1) db.exec(`CREATE TABLE pulls(id TEXT PRIMARY KEY, book TEXT NOT NULL, data TEXT NOT NULL) STRICT;
        CREATE TABLE sources(id TEXT PRIMARY KEY, book TEXT NOT NULL, fetched INTEGER NOT NULL, data TEXT NOT NULL) STRICT;
        PRAGMA user_version=2`)
      if (version !== 3) db.exec(`CREATE TABLE submissions(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, data TEXT NOT NULL) STRICT;
        CREATE INDEX submissions_id ON submissions(id,seq);
        PRAGMA user_version=3`)
    })
  } catch (error) { db.close(); throw error }

  const shelf = sourceShelf(db, path, atomic)
  const list = () => db.prepare('SELECT state FROM sites ORDER BY rowid').all().map(row => JSON.parse(String(row.state)) as SiteState)
  function save(row: SiteState) {
    db.prepare('INSERT INTO sites VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state')
      .run(row.id, row.address, JSON.stringify(row))
  }

  return {
    close: () => db.close(), list, shelf, outbox: submissionLedger(db, atomic),
    manual(entries: PublicationEntry[]) {
      return atomic(() => {
        const hashes = new Map(entries.map(row => [row.chapterNumber, digest(row.externalContent)]))
        const old = db.prepare('SELECT chapter,hash FROM manual').all()
        for (const row of old) if (!hashes.has(Number(row.chapter))) db.prepare('DELETE FROM manual WHERE chapter=?').run(row.chapter)
        const put = db.prepare('INSERT INTO manual VALUES (?,?) ON CONFLICT(chapter) DO UPDATE SET hash=excluded.hash WHERE hash<>excluded.hash')
        for (const [chapter, hash] of hashes) put.run(chapter, hash)
        const rows = db.prepare('SELECT chapter,hash FROM manual').all()
        if (rows.length !== entries.length || rows.some(row => hashes.get(Number(row.chapter)) !== row.hash)) throw new Error('manual')
        return rows.length
      })
    },
    /** 写前重读版本。暂停、解绑或其他窗口刷新均使在途响应失效。 */
    update(before: SiteState, patch: Partial<SiteState> | null) {
      return atomic(() => {
        const current = list().find(row => row.id === before.id)
        if (current?.revision !== before.revision) return
        if (patch) save({ ...before, ...patch, revision: before.revision + 1 })
        else {
          shelf.forgetSubscription(before.id)
          db.prepare('DELETE FROM seen WHERE site=?').run(before.id)
          db.prepare('DELETE FROM sites WHERE id=?').run(before.id)
        }
      })
    },
    record(snapshot: SiteSnapshot, now: number, validators: { etag?: string; modified?: string }, before?: SiteState) {
      return atomic(() => {
        const old = list().find(row => row.address === snapshot.address)
        if (old?.id !== before?.id || old?.revision !== before?.revision) return []
        if (old && (old.work !== snapshot.work || old.kind !== snapshot.kind)) throw new Error('identity')
        const id = old?.id ?? randomUUID()
        const received = new Map(snapshot.items.map(item => [item.id, item]))
        const known = new Map(old?.items.map(item => [item.id, item]))
        const changed: string[] = []
        const mark = db.prepare('INSERT OR IGNORE INTO seen VALUES (?,?)')
        for (const item of snapshot.items) {
          const previous = known.get(item.id)
          if (previous && snapshot.kind === 'atom' && previous.updated > item.updated) {
            received.set(item.id, { ...previous, missing: false })
            continue
          }
          // 标题也参与版本判定，覆盖时间戳相同的改名。缺项仅待核实，不能推断下架。
          const version = digest(JSON.stringify([item.id, item.updated, item.title, item.summary, item.link, snapshot.episodes, snapshot.kind === 'narou' ? snapshot.author : null]))
          if (mark.run(id, version).changes && old) changed.push(item.id)
        }
        for (const [key, item] of known) if (!received.has(key)) received.set(key, { ...item, missing: true })
        save({ ...snapshot, ...validators, id, items: [...received.values()], changed, last: now, next: now + interval,
          failures: 0, paused: false, revision: (old?.revision ?? 0) + 1 })
        return changed
      })
    },
  }
}
