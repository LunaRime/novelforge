import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createProjectUpdateSnapshot } from './project-snapshot'

describe('升级前 SQLite 一致性副本', () => {
  it('包含尚在 WAL 中的已提交内容，并留下可核验清单', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nf-update-snapshot-'))
    const source = new DatabaseSync(path.join(root, 'project.db'))
    try {
      source.exec('PRAGMA journal_mode = WAL; CREATE TABLE drafts(body TEXT); INSERT INTO drafts VALUES (\'已保存正文\')')
      const directory = path.join(root, 'snapshots')
      const snapshot = await createProjectUpdateSnapshot({
        backup: destination => backup(source, destination),
        pragma: statement => source.prepare(`PRAGMA ${statement}`).all(),
      }, root, directory, file => {
        const copy = new DatabaseSync(file, { readOnly: true })
        try {
          expect(copy.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
          expect(copy.prepare('SELECT body FROM drafts').get()).toEqual({ body: '已保存正文' })
        } finally { copy.close() }
      }, () => true)
      const manifestName = snapshot.fileName.replace(/\.db$/, '.json')
      expect(JSON.parse(await readFile(path.join(directory, manifestName), 'utf8'))).toEqual(snapshot)
      expect(snapshot.bytes).toBeGreaterThan(0)
      expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/)
    } finally { source.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('检查点忙或作品切换时不公布副本', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nf-update-snapshot-fail-'))
    const source = new DatabaseSync(path.join(root, 'project.db'))
    try {
      source.exec('CREATE TABLE drafts(body TEXT); INSERT INTO drafts VALUES (\'正文\')')
      const directory = path.join(root, 'snapshots')
      const port = { backup: (destination: string) => backup(source, destination), pragma: () => [{ busy: 1 }] }
      await expect(createProjectUpdateSnapshot(port, root, directory, () => {}, () => true)).rejects.toThrow('checkpoint')
      await expect(createProjectUpdateSnapshot(port, root, directory, () => {}, () => false)).rejects.toThrow('project-changed')
      expect(await readdir(directory)).toEqual([])
    } finally { source.close(); await rm(root, { recursive: true, force: true }) }
  })
})
