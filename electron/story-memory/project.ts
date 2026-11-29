import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { getProjectDataDir } from '../utils/config-utils'
import { openStoryMemory, type StoryMemoryRepository } from './repository'

function storyMemoryDirectory(projectPath: string): string | null {
  const data = getProjectDataDir(projectPath)
  const directory = join(data, 'memory-v2')
  for (const dir of [data, directory]) {
    const existing = lstatSync(dir, { throwIfNoEntry: false })
    if (existing && !existing.isDirectory()) return null
  }
  return directory
}

/** 先检查作品是否有账本。默认关闭的作品在状态读取或启动时不创建来源表。 */
export function storyMemoryExists(projectPath: string): boolean {
  try {
    const directory = storyMemoryDirectory(projectPath)
    return !!directory && lstatSync(join(directory, 'memory.db'), { throwIfNoEntry: false })?.isFile() === true
  } catch { return false }
}

/** 目录名及数据库名固定。项目路径应由已授权的主进程会话提供。 */
export function openProjectStoryMemory(projectPath: string, projectId: string, create = false): StoryMemoryRepository | null {
  const directory = storyMemoryDirectory(projectPath)
  if (!directory) return null
  const existing = lstatSync(join(directory, 'memory.db'), { throwIfNoEntry: false })
  if (existing && !existing.isFile()) return null
  if (!create && !existing) return null
  return openStoryMemory(directory, projectId)
}

export function withEnabledStoryMemory<T>(projectPath: string, projectId: string, run: (repo: StoryMemoryRepository) => T): T | null {
  const repo = openProjectStoryMemory(projectPath, projectId)
  if (!repo) return null
  try { return repo.isEnabled() ? run(repo) : null }
  finally { repo.close() }
}
