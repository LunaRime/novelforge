import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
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

async function fileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

/** SQLite 只读核验也可能留下 WAL/SHM 侧文件；快照只发布独立数据库。 */
async function removeBackupSidecars(basePath: string): Promise<void> {
  for (const suffix of ['-wal', '-shm']) {
    try { await unlink(`${basePath}${suffix}`) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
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
    const digest = await fileSha256(temporary)
    if (!stillCurrent()) throw new Error('project-changed-during-update-backup')
    const snapshot: ProjectUpdateSnapshot = {
      formatVersion: 1, projectPath, fileName, bytes: size,
      sha256: digest, createdAt: new Date().toISOString(),
    }
    await rename(temporary, destination)
    await removeBackupSidecars(temporary)
    // 用最终路径重新打开，确认不依赖临时 WAL/SHM 也能独立读取。
    verify(destination)
    await removeBackupSidecars(destination)
    await writeFile(manifestTemporary, JSON.stringify(snapshot), { flag: 'wx' })
    await rename(manifestTemporary, manifestPath)
    return snapshot
  } catch (error) {
    // 未公布或不完整的副本不提供回滚资格；原项目库始终保持原位。
    await Promise.all([
      temporary, destination, manifestTemporary,
      `${temporary}-wal`, `${temporary}-shm`, `${destination}-wal`, `${destination}-shm`,
    ].map(file => unlink(file).catch(() => {})))
    throw error
  }
}

/** 仅向独立目录导出已核验副本；绝不覆盖作品库或唯一快照。 */
export async function exportProjectUpdateSnapshot(
  snapshot: ProjectUpdateSnapshot, snapshotDirectory: string, exportDirectory: string,
  verify: (filePath: string) => void,
): Promise<string> {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.db$/.test(snapshot.fileName) ||
    !Number.isSafeInteger(snapshot.bytes) || snapshot.bytes < 1 || !/^[a-f0-9]{64}$/.test(snapshot.sha256)) {
    throw new Error('project-update-snapshot-identity-invalid')
  }
  const source = path.join(snapshotDirectory, snapshot.fileName)
  const manifest = path.join(snapshotDirectory, snapshot.fileName.replace(/\.db$/, '.json'))
  const [sourceInfo, manifestInfo] = await Promise.all([lstat(source), lstat(manifest)])
  if (!sourceInfo.isFile() || !manifestInfo.isFile() || sourceInfo.size !== snapshot.bytes) {
    throw new Error('project-update-snapshot-invalid')
  }
  const stored: unknown = JSON.parse(await readFile(manifest, 'utf8'))
  if (!stored || typeof stored !== 'object' ||
    Object.keys(snapshot).some(key => (stored as Record<string, unknown>)[key] !== snapshot[key as keyof ProjectUpdateSnapshot]) ||
    await fileSha256(source) !== snapshot.sha256) {
    throw new Error('project-update-snapshot-mismatch')
  }
  verify(source)
  await mkdir(exportDirectory, { recursive: true, mode: 0o700 })
  const destination = path.join(exportDirectory, `recovered-${snapshot.fileName}`)
  await copyFile(source, destination, constants.COPYFILE_EXCL)
  try {
    const copied = await stat(destination)
    if (copied.size !== snapshot.bytes || await fileSha256(destination) !== snapshot.sha256) {
      throw new Error('project-update-export-mismatch')
    }
    verify(destination)
    return destination
  } catch (error) {
    await unlink(destination).catch(() => {})
    throw error
  }
}
