import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { advanceUpdateAttempt, beginUpdateAttempt, readUpdateAttempt } from './attempt-store'

const digest = `sha256:${'a'.repeat(64)}`

describe('更新尝试回执', () => {
  it('只关联受校验的 SQLite 快照，不接受路径形态被篡改的清单', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-attempt-snapshot-'))
    const projectSnapshot = { formatVersion: 1 as const, projectPath: 'C:\\Novel',
      fileName: `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}.db`,
      bytes: 4096, sha256: 'a'.repeat(64), createdAt: new Date().toISOString() }
    await beginUpdateAttempt(home, '0.1.7', '0.1.8', digest, projectSnapshot)
    expect((await readUpdateAttempt(home))?.projectSnapshot).toEqual(projectSnapshot)
    const file = path.join(home, 'attempt.json')
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    raw.projectSnapshot = { ...projectSnapshot, fileName: '../other.db' }
    await writeFile(file, JSON.stringify(raw))
    expect(await readUpdateAttempt(home)).toBeNull()
  })

  it('记录启动尝试并在重启后确认渲染层就绪', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-attempt-'))
    const started = await beginUpdateAttempt(home, '0.1.7', '0.1.8-beta.1', digest)
    expect((await readUpdateAttempt(home))?.phase).toBe('launching')
    await advanceUpdateAttempt(home, started.attemptId, 'launched')
    const completed = await advanceUpdateAttempt(home, started.attemptId, 'renderer-ready')
    expect(completed).toMatchObject({ phase: 'renderer-ready', targetVersion: '0.1.8-beta.1' })
    expect((await advanceUpdateAttempt(home, started.attemptId, 'project-ready')).phase).toBe('project-ready')
    await expect(advanceUpdateAttempt(home, started.attemptId, 'launch-failed')).rejects.toThrow()
  })

  it('拒绝旧回调覆盖新尝试，损坏回执不表示健康', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-attempt-'))
    const first = await beginUpdateAttempt(home, '0.1.7', '0.1.8-beta.1', digest)
    const second = await beginUpdateAttempt(home, '0.1.7', '0.1.8-beta.2', digest)
    await expect(advanceUpdateAttempt(home, first.attemptId, 'launched')).rejects.toThrow('失效')
    expect((await readUpdateAttempt(home))?.attemptId).toBe(second.attemptId)
    const file = path.join(home, 'attempt.json')
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    raw.targetVersion = '../other.exe'
    await writeFile(file, JSON.stringify(raw))
    expect(await readUpdateAttempt(home)).toBeNull()
  })

  it('无效版本和散列不能登记安装尝试', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-attempt-'))
    await expect(beginUpdateAttempt(home, '../evil', '0.1.8', digest)).rejects.toThrow()
    await expect(beginUpdateAttempt(home, '0.1.7', '0.1.8', 'sha256:bad')).rejects.toThrow()
    expect(await readUpdateAttempt(home)).toBeNull()
  })
})
