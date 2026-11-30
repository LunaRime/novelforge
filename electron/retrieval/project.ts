import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { assertProjectWriteHasNoLinks } from '../security/project-write-path'
import { getProjectDataDir } from '../utils/config-utils'
import { RetrievalGenerationStore } from './generations'

/** 未启用的作品不会因读索引状态创建目录或来源回执。 */
export function retrievalTrackingExists(projectPath: string): boolean {
  try {
    const data = getProjectDataDir(projectPath)
    return lstatSync(data, { throwIfNoEntry: false })?.isDirectory() === true
      && lstatSync(join(data, 'retrieval-v2'), { throwIfNoEntry: false })?.isDirectory() === true
  } catch { return false }
}

/** 显式建库先登记追踪目录，保证初次扫描过程中写入的新正式稿也进入来源日志。 */
export function startRetrievalTracking(projectPath: string): void {
  const directory = join(getProjectDataDir(projectPath), 'retrieval-v2')
  assertProjectWriteHasNoLinks(directory, projectPath)
  mkdirSync(directory, { recursive: true })
}

export function hasPublishedRetrieval(projectPath: string): boolean {
  return retrievalTrackingExists(projectPath) && new RetrievalGenerationStore(getProjectDataDir(projectPath)).hasActive()
}
