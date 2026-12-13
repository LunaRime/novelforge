import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { artworkStore } from '../../electron/services/artwork-store'
import type { ArtJob } from '../shared/artwork'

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
