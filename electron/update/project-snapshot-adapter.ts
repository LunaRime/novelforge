import path from 'node:path'
import Database from 'better-sqlite3'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { NOVELFORGE_HOME } from '../utils/config-utils'
import { createProjectUpdateSnapshot, exportProjectUpdateSnapshot, type ProjectUpdateSnapshot } from './project-snapshot'

/** 只备份当前主连接；文件项目的保留库由独立的恢复检查处理。 */
export async function prepareProjectSnapshotForUpdate(): Promise<ProjectUpdateSnapshot | null> {
  const db = getProjectDb()
  const projectPath = getCurrentProjectPath()
  if (!db && !projectPath) return null
  if (!db || !projectPath) throw new Error('project-update-database-unavailable')
  return createProjectUpdateSnapshot(db, projectPath, path.join(NOVELFORGE_HOME, 'updates', 'project-snapshots'),
    snapshotPath => {
      const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true })
      try {
        if (snapshot.pragma('integrity_check', { simple: true }) !== 'ok') {
          throw new Error('project-update-backup-integrity-failed')
        }
      } finally { snapshot.close() }
    },
    () => getProjectDb() === db && getCurrentProjectPath() === projectPath)
}

/** 恢复导出只使用当前更新回执关联的受控快照，并复核 SQLite 文件本身。 */
export async function exportVerifiedProjectSnapshot(snapshot: ProjectUpdateSnapshot, exportDirectory: string): Promise<string> {
  const snapshotDirectory = path.join(NOVELFORGE_HOME, 'updates', 'project-snapshots')
  return exportProjectUpdateSnapshot(snapshot, snapshotDirectory, exportDirectory, snapshotPath => {
    const db = new Database(snapshotPath, { readonly: true, fileMustExist: true })
    try {
      if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
        throw new Error('project-update-backup-integrity-failed')
      }
    } finally { db.close() }
  })
}
