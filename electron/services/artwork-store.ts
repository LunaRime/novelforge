import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { validatedDesign, type CoverDesign, type CoverVersion } from '../../src/shared/cover-design'
import { reserveCloud, type CloudRequest } from '../../src/shared/artwork-cloud'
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
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if ((version !== 1 && version !== 2) || !db.prepare('SELECT 1 FROM owner WHERE id=?').get(owner)) throw new Error('storage')
    // v1 的任务和图片原样保留。采用历史只追加，最后一次采用决定当前封面。
    if (version === 1) db.exec(`CREATE TABLE IF NOT EXISTS cover_bases(hash TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS cover_versions(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS cover_adoptions(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, created INTEGER NOT NULL) STRICT;
      PRAGMA user_version=2`)
    db.exec('COMMIT')
  } catch (error) { db.close(); throw error }

  function save(job: ArtJob, reservation?: CloudRequest) {
    if (!operationId.test(job.id)) throw new Error('invalid')
    db.exec('BEGIN IMMEDIATE')
    try {
      if (reservation) {
        // 在同一写事务完成查重、累计额度复核和操作登记，防止双窗口并发超限。
        if (db.prepare('SELECT 1 FROM jobs WHERE id=?').get(job.id)) throw new Error('duplicate')
        job.cloud = reserveCloud(list(), reservation)
      }
      const data = JSON.stringify(job)
      db.prepare('INSERT INTO jobs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(job.id, data)
      db.prepare('INSERT INTO events(job,data) VALUES (?,?)').run(job.id, data)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  function readObject(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid')
    const path = join(objects, hash)
    const info = safe(path)
    if (!info || info.size > imageLimit) throw new Error('storage')
    const bytes = readFileSync(path)
    if (artHash(bytes) !== hash) throw new Error('storage')
    return bytes
  }
  function putObject(bytes: Buffer) {
    if (!bytes.length || bytes.length > imageLimit) throw new Error('storage')
    const hash = artHash(bytes)
    const target = join(objects, hash)
    if (!safe(target)) {
      const temp = join(objects, randomUUID() + '.tmp')
      safe(temp)
      writeFileSync(temp, bytes, { flag: 'wx', flush: true })
      try { renameSync(temp, target) } catch (error) { unlinkSync(temp); throw error }
    }
    readObject(hash)
    return hash
  }
  function read(hash: string) {
    const bytes = readObject(hash)
    validatePng(bytes)
    return bytes
  }
  function store(bytes: Buffer) {
    validatePng(bytes)
    return putObject(bytes)
  }
  function base(hash: string) {
    if (db.prepare('SELECT 1 FROM cover_bases WHERE hash=?').get(hash)) return readObject(hash)
    if (!db.prepare("SELECT 1 FROM jobs WHERE json_extract(data,'$.image')=?").get(hash)) throw new Error('invalid')
    return read(hash)
  }
  function parseVersion(data: string): CoverVersion {
    const v = JSON.parse(data) as CoverVersion
    if (!operationId.test(v.id) || !/^[a-f0-9]{64}$/.test(v.hash)) throw new Error('storage')
    return { ...v, design: validatedDesign(v.design) }
  }
  function frozen(id: string) {
    const row = db.prepare('SELECT data FROM cover_versions WHERE id=?').get(id)
    if (!row) throw new Error('invalid')
    const version = parseVersion(String(row.data))
    const bytes = readObject(version.hash)
    if (version.id !== id || bytes.length !== version.bytes) throw new Error('storage')
    return { version, bytes }
  }
  const covers = {
    base, frozen,
    importBase(bytes: Buffer) {
      const hash = putObject(bytes)
      db.prepare('INSERT OR IGNORE INTO cover_bases VALUES (?)').run(hash)
      return hash
    },
    list() {
      const versions = db.prepare('SELECT data FROM cover_versions ORDER BY rowid DESC').all().map(r => parseVersion(String(r.data)))
      const current = db.prepare('SELECT id FROM cover_adoptions ORDER BY seq DESC LIMIT 1').get()?.id
      return { versions, current: typeof current === 'string' ? current : undefined }
    },
    save(input: CoverDesign, bytes: Buffer) {
      const design = validatedDesign(input)
      base(design.base)
      if (bytes.length > design.maxKiB * 1024) throw new Error('size')
      const version: CoverVersion = { id: randomUUID(), design, hash: putObject(bytes), bytes: bytes.length, created: Date.now() }
      db.prepare('INSERT INTO cover_versions VALUES (?,?)').run(version.id, JSON.stringify(version))
      return version.id
    },
    adopt(id: string) {
      frozen(id)
      db.prepare('INSERT INTO cover_adoptions(id,created) VALUES (?,?)').run(id, Date.now())
    },
  }
  const list = () => db.prepare('SELECT data FROM jobs ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.data)) as ArtJob)
  return {
    save, read, store, covers, close: () => db.close(), list,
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
