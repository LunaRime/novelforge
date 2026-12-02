import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface ProjectSnapshotDatabase {
  backup(destination: string): Promise<unknown>
  pragma(statement: string): unknown
}

export interface ProjectUpdateSnapshot {
  formatVersion: 1
  projectPath: string
  fileName: string
  bytes: number
  sha256: string
  createdAt: string
}

/** 用 SQLite backup API 取得包含 WAL 已提交页的一致性副本，校验后才公布清单。 */
export async function createProjectUpdateSnapshot(
  db: ProjectSnapshotDatabase, projectPath: string, directory: string,
  verify: (filePath: string) => void,
  stillCurrent: () => boolean,
): Promise<ProjectUpdateSnapshot> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const id = randomUUID()
  const fileName = `${id}.db`
  const temporary = path.join(directory, `${id}.db.tmp`)
  const destination = path.join(directory, fileName)
  const manifestPath = path.join(directory, `${id}.json`)
  const manifestTemporary = path.join(directory, `${id}.json.tmp`)
  try {
    await db.backup(temporary)
    if (!stillCurrent()) throw new Error('project-changed-during-update-backup')
    verify(temporary)
    const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>
    if (!Array.isArray(checkpoint) || checkpoint.length !== 1 || checkpoint[0]?.busy !== 0) {
      throw new Error('project-update-checkpoint-busy')
    }
    const { size } = await stat(temporary)
    if (size < 1 || !stillCurrent()) throw new Error('project-update-backup-invalid')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(temporary)) hash.update(chunk)
    if (!stillCurrent()) throw new Error('project-changed-during-update-backup')
    const snapshot: ProjectUpdateSnapshot = {
      formatVersion: 1, projectPath, fileName, bytes: size,
      sha256: hash.digest('hex'), createdAt: new Date().toISOString(),
    }
    await rename(temporary, destination)
    await writeFile(manifestTemporary, JSON.stringify(snapshot), { flag: 'wx' })
    await rename(manifestTemporary, manifestPath)
    return snapshot
  } catch (error) {
    // 未公布或不完整的副本不提供回滚资格；原项目库始终保持原位。
    await Promise.all([temporary, destination, manifestTemporary].map(file => unlink(file).catch(() => {})))
    throw error
  }
}
