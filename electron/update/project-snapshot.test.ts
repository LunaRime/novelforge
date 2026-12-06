import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createProjectUpdateSnapshot, exportProjectUpdateSnapshot } from './project-snapshot'

describe('升级前 SQLite 一致性副本', () => {
  it('发布前复核独立快照并移除备份临时侧文件', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nf-update-standalone-'))
    const source = new DatabaseSync(path.join(root, 'project.db'))
    try {
      source.exec("CREATE TABLE drafts(body TEXT); INSERT INTO drafts VALUES ('保留的正文')")
      const directory = path.join(root, 'snapshots')
      const verified: string[] = []
      const snapshot = await createProjectUpdateSnapshot({
        backup: async destination => {
          await backup(source, destination)
          await writeFile(`${destination}-wal`, '')
          await writeFile(`${destination}-shm`, '')
        },
        pragma: () => [{ busy: 0 }],
      }, root, directory, file => {
        const copy = new DatabaseSync(file, { readOnly: true })
        try { expect(copy.prepare('SELECT body FROM drafts').get()).toEqual({ body: '保留的正文' }) }
        finally { copy.close() }
        verified.push(file)
      }, () => true)
      expect(verified).toContain(path.join(directory, snapshot.fileName))
      expect((await readdir(directory)).sort()).toEqual([
        snapshot.fileName, snapshot.fileName.replace(/\.db$/, '.json'),
      ].sort())
    } finally { source.close(); await rm(root, { recursive: true, force: true }) }
  })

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

  it('独立导出已核验正文，拒绝损坏快照且不覆盖已有导出', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nf-update-export-'))
    const source = new DatabaseSync(path.join(root, 'project.db'))
    try {
      source.exec('CREATE TABLE drafts(body TEXT); INSERT INTO drafts VALUES (\'升级前正文\')')
      const snapshots = path.join(root, 'snapshots')
      const exports = path.join(root, 'exports')
      const snapshot = await createProjectUpdateSnapshot({
        backup: destination => backup(source, destination),
        pragma: statement => source.prepare(`PRAGMA ${statement}`).all(),
      }, root, snapshots, () => {}, () => true)
      const verify = (file: string) => {
        const db = new DatabaseSync(file, { readOnly: true })
        try {
          expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
        } finally { db.close() }
      }
      const exported = await exportProjectUpdateSnapshot(snapshot, snapshots, exports, verify)
      const recovered = new DatabaseSync(exported, { readOnly: true })
      try { expect(recovered.prepare('SELECT body FROM drafts').get()).toEqual({ body: '升级前正文' }) }
      finally { recovered.close() }
      await expect(exportProjectUpdateSnapshot(snapshot, snapshots, exports, verify)).rejects.toThrow()
      expect(await readdir(exports)).toEqual([path.basename(exported)])

      const manifest = path.join(snapshots, snapshot.fileName.replace(/\.db$/, '.json'))
      await writeFile(manifest, JSON.stringify({ ...snapshot, bytes: snapshot.bytes + 1 }))
      await expect(exportProjectUpdateSnapshot(snapshot, snapshots, path.join(root, 'other'), verify)).rejects.toThrow()
      await writeFile(manifest, JSON.stringify(snapshot))
      await writeFile(path.join(snapshots, snapshot.fileName), '损坏的副本')
      await expect(exportProjectUpdateSnapshot(snapshot, snapshots, path.join(root, 'other'), verify)).rejects.toThrow()
      expect(await readFile(exported, 'utf8')).not.toBe('损坏的副本')
    } finally { source.close(); await rm(root, { recursive: true, force: true }) }
  })
})
