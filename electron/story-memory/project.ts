import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { getProjectDataDir } from '../utils/config-utils'
import { openStoryMemory, type StoryMemoryRepository } from './repository'

/** 目录名及数据库名固定。项目路径应由已授权的主进程会话提供。 */
export function openProjectStoryMemory(projectPath: string, projectId: string, create = false): StoryMemoryRepository | null {
  const data = getProjectDataDir(projectPath)
  const directory = join(data, 'memory-v2')
  const file = join(directory, 'memory.db')
  for (const dir of [data, directory]) {
    const existing = lstatSync(dir, { throwIfNoEntry: false })
    if (existing && !existing.isDirectory()) return null
  }
  const existing = lstatSync(file, { throwIfNoEntry: false })
  if (existing && !existing.isFile()) return null
  if (!create && !existsSync(file)) return null
  return openStoryMemory(directory, projectId)
}

export function withEnabledStoryMemory<T>(projectPath: string, projectId: string, run: (repo: StoryMemoryRepository) => T): T | null {
  const repo = openProjectStoryMemory(projectPath, projectId)
  if (!repo) return null
  try { return repo.isEnabled() ? run(repo) : null }
  finally { repo.close() }
}
