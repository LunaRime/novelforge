import type { MemorySourceScope } from '../../src/core'
import type Database from 'better-sqlite3'
import { parseAliases } from '../../src/services/character-normalize'
import type { MemorySourceChange } from './memory-source-journal'

export const MAIN_STORY_BRANCH = 'main'

export interface MemoryCharacterIdentity { uid: string; name: string; aliases: string[] }

export interface MemorySourceReader {
  projectPath: string
  scope(): MemorySourceScope
  listChanges(after: number, limit: number): Promise<MemorySourceChange[]>
  /** 恢复事件不等于当前正文仍有效，执行模型任务前必须重新核对。 */
  readCurrent(change: MemorySourceChange): Promise<string | null>
  /** 持来源锁复核后提交，撤回回执使用空文本，旧回执不调用回调。 */
  commitIfCurrent<T>(change: MemorySourceChange, commit: (text: string) => T): Promise<T | null>
  reconcile(after?: number, limit?: number): Promise<{ next: number | null }>
  /** 投稿标题由对应项目存储读取，禁止从文件名推断。 */
  publicationTitle?(chapter: number): Promise<string | null | undefined>
  volumeRanges?(): { number: number; start: number; end: number }[]
  characterIdentities?(): MemoryCharacterIdentity[]
}

/** 冻结库可能早于角色 UID 迁移。只接入来源库已分配的稳定身份。 */
export function readMemoryCharacterIdentities(db: Database.Database): MemoryCharacterIdentity[] {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('characters') WHERE name='uid'").get()) return []
  const rows = db.prepare("SELECT uid,name,aliases FROM characters WHERE uid IS NOT NULL AND uid<>''")
    .all() as { uid: string; name: string; aliases: string | null }[]
  return rows.map(({ uid, name, aliases }) => ({ uid, name, aliases: parseAliases(aliases) }))
}

export function validateReconcileRange(after: number, limit: number): void {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('Invalid memory source reconciliation range')
  }
}
