import { newCover } from '../shared/cover-design'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { artworkStore } from '../../electron/services/artwork-store'
import { writeFileSync as diskWrite } from 'node:fs'
import type { ArtJob } from '../shared/artwork'

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

it('断线后保留同一任务和远端编号，拒绝错项目、非法路径、越界尺寸和被替换的对象', () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-art-'))
  let store = artworkStore(root, root, 'a')
  try {
    const job: ArtJob = { id: randomUUID(), state: 'queued', template: 'sd-v1', model: 'm', seed: 1,
      width: 512, height: 768, prompt: '雨', created: 1 }
    store.save(job)
    store.save({ ...job, remote: 'abc', state: 'submitted' })
    store.close()
    expect(() => artworkStore(root, root, 'b')).toThrow('storage')
    store = artworkStore(root, root, 'a')
    expect(store.list()).toHaveLength(1)
    expect(store.get(job.id)?.remote).toBe('abc')
    expect(() => store.read('../x')).toThrow('invalid')
    const header = Buffer.alloc(40)
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(header)
    expect(() => store.store(header)).toThrow('failed')
    header.writeUInt32BE(512, 16)
    header.writeUInt32BE(768, 20)
    const hash = store.store(header)
    expect(store.store(header)).toBe(hash)
    writeFileSync(join(root, 'artwork', 'objects', hash), 'bad')
    expect(() => store.read(hash)).toThrow('storage')
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

it('画册 v1 迁移保留任务，保存新尺寸不更换采用版本，重开可回选且损坏对象不能采用', () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-cover-'))
  const blank = artworkStore(root, root, 'a')
  blank.close()
  const db = new DatabaseSync(join(root, 'artwork', 'catalog.db'))
  db.exec("DROP TABLE cover_bases; DROP TABLE cover_versions; DROP TABLE cover_adoptions; PRAGMA user_version=1; INSERT INTO jobs VALUES ('old','{}')")
  db.close()
  let store = artworkStore(root, root, 'a')
  try {
    expect(store.list()).toHaveLength(1)
    const base = store.covers.importBase(Buffer.from('base'))
    const design = { ...newCover(), base }
    const first = store.covers.save(design, Buffer.from('first'))
    expect(store.covers.list().current).toBeUndefined()
    store.covers.adopt(first)
    const second = store.covers.save({ ...design, width: 600, height: 900 }, Buffer.from('second'))
    expect(store.covers.list().current).toBe(first)
    expect(() => store.covers.save({ ...design, maxKiB: 1 }, Buffer.alloc(1025))).toThrow('size')
    store.covers.adopt(second)
    store.close()
    store = artworkStore(root, root, 'a')
    expect(store.covers.list().current).toBe(second)
    expect(store.covers.list().versions).toHaveLength(2)
    expect(store.covers.frozen(first).bytes.toString()).toBe('first')
    store.covers.adopt(first)
    const { hash } = store.covers.frozen(second).version
    writeFileSync(join(root, 'artwork', 'objects', hash), 'bad')
    expect(() => store.covers.adopt(second)).toThrow('storage')
    expect(store.covers.list().current).toBe(first)
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

it('同项目两个连接重复提交只计一次，满盘后保留远端编号且另一连接仍受限额', () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-credit-'))
  const first = artworkStore(root, root, 'a')
  const other = artworkStore(root, root, 'a')
  try {
    const job: ArtJob = { id: randomUUID(), state: 'queued', template: 'bfl-v1', model: 'flux-pro-1.1', seed: 1,
      width: 512, height: 768, prompt: '雨', created: 1 }
    first.save(job, { limit: 4 })
    expect(() => other.save(job, { limit: 8 })).toThrow('duplicate')
    first.save({ ...job, remote: 'original', state: 'fetching' })
    const png = Buffer.alloc(40)
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png)
    png.writeUInt32BE(512, 16)
    png.writeUInt32BE(768, 20)
    vi.mocked(diskWrite).mockImplementationOnce(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) })
    expect(() => first.store(png)).toThrow('full')
    expect(() => other.save({ ...job, id: randomUUID() }, { limit: 7 })).toThrow('budget')
    expect(first.list()).toHaveLength(1)
    expect(other.get(job.id)?.remote).toBe('original')
  } finally { first.close(); other.close(); rmSync(root, { recursive: true, force: true }) }
})
