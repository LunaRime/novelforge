import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ArtJob } from '../../src/shared/artwork'
import { assertProjectWriteHasNoLinks } from '../security/project-write-path'
import { imageLimit } from './artwork-comfy'

export const artHash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
export const operationId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

/** 先核对 PNG 头部和固定工作画幅，随后由主进程解码并重编码，去除工作流元数据。 */
export function validatePng(bytes: Buffer) {
  if (bytes.length < 33 || bytes.length > imageLimit || bytes.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452'
    || bytes.readUInt32BE(16) !== 512 || bytes.readUInt32BE(20) !== 768) throw new Error('failed')
}

export function artworkStore(root: string, dataDir: string, owner: string) {
  const directory = join(dataDir, 'artwork')
  const objects = join(directory, 'objects')
  const file = join(directory, 'catalog.db')
  function safe(path: string) {
    assertProjectWriteHasNoLinks(path, root)
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('storage')
    return entry
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) safe(file + suffix)
  assertProjectWriteHasNoLinks(objects, root)
  mkdirSync(objects, { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE')
    if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
      db.exec(`CREATE TABLE owner(id TEXT PRIMARY KEY) STRICT;
        CREATE TABLE jobs(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
        CREATE TABLE events(seq INTEGER PRIMARY KEY, job TEXT NOT NULL, data TEXT NOT NULL) STRICT;
        PRAGMA user_version=1`)
      db.prepare('INSERT INTO owner VALUES (?)').run(owner)
    }
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 || !db.prepare('SELECT 1 FROM owner WHERE id=?').get(owner)) throw new Error('storage')
    db.exec('COMMIT')
  } catch (error) { db.close(); throw error }

  function save(job: ArtJob) {
    if (!operationId.test(job.id)) throw new Error('invalid')
    const data = JSON.stringify(job)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO jobs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(job.id, data)
      db.prepare('INSERT INTO events(job,data) VALUES (?,?)').run(job.id, data)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  function read(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid')
    const path = join(objects, hash)
    const info = safe(path)
    if (!info || info.size > imageLimit) throw new Error('storage')
    const bytes = readFileSync(path)
    if (artHash(bytes) !== hash) throw new Error('storage')
    validatePng(bytes)
    return bytes
  }
  function store(bytes: Buffer) {
    validatePng(bytes)
    const hash = artHash(bytes)
    const target = join(objects, hash)
    if (!safe(target)) {
      const temp = join(objects, randomUUID() + '.tmp')
      safe(temp)
      writeFileSync(temp, bytes, { flag: 'wx', flush: true })
      try { renameSync(temp, target) } catch (error) { unlinkSync(temp); throw error }
    }
    read(hash)
    return hash
  }
  return {
    save, read, store, close: () => db.close(),
    list: () => db.prepare('SELECT data FROM jobs ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.data)) as ArtJob),
    get(id: string): ArtJob | undefined {
      if (!operationId.test(id)) throw new Error('invalid')
      const row = db.prepare('SELECT data FROM jobs WHERE id=?').get(id)
      if (!row) return
      const job = JSON.parse(String(row.data)) as ArtJob
      if (job.id !== id) throw new Error('storage')
      return job
    },
  }
}
