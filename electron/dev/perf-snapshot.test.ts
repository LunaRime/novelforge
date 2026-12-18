import { expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getPerfSnapshot } from './perf-snapshot'

const fixture = vi.hoisted(() => ({ dir: '', metrics: vi.fn(() => []) }))
vi.mock('electron', () => ({ app: { getAppMetrics: fixture.metrics } }))
vi.mock('../database', () => ({ getCurrentProjectPath: () => null }))
vi.mock('../utils/config-utils', () => ({ get APP_CONFIG_HOME() { return fixture.dir } }))

it('并发窗口共享统计，自动刷新仅复用日志，手动可见轮转后的文件', async () => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-perf-'))
  const dir = path.join(fixture.dir, 'logs', 'day')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'one.log'), 'abc')
    fs.writeFileSync(path.join(dir, 'skip.txt'), '12345')
    const reads = Array.from({ length: 4 }, () => getPerfSnapshot())
    const snapshots = await Promise.all(reads)
    expect(fixture.metrics).toHaveBeenCalledOnce()
    expect(snapshots[0].logs).toMatchObject({ files: 1, bytes: 3 })
    fs.writeFileSync(path.join(dir, 'two.log'), 'd')
    expect((await getPerfSnapshot()).logs).toEqual(snapshots[0].logs)
    expect(fixture.metrics).toHaveBeenCalledTimes(2)
    expect((await getPerfSnapshot(true)).logs).toMatchObject({ files: 2, bytes: 4 })
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
