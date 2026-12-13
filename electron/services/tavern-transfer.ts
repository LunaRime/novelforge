import { createHash } from 'node:crypto'
import { tavernAddition, tavernLines, type TavernReceipt, type TavernTable, type TavernTransfer } from '../../src/shared/tavern'
import { getProjectDb } from '../database'
import { DraftRepository } from '../repositories/draft-repository'
import { RevisionRepository } from '../repositories/revision-repository'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** 与写作回执一样按需建表。浏览旧项目时不执行 DDL。 */
export function tavernHistory(tableId: string): TavernReceipt[] {
  const db = getProjectDb()
  if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tavern_receipts'").get()) return []
  return db.prepare('SELECT receipt FROM tavern_receipts WHERE branch=? ORDER BY rowid DESC').all(tableId)
    .map(row => JSON.parse((row as { receipt: string }).receipt) as TavernReceipt)
}

/** 只接受已落盘的事件。渲染端回传预览用于比对，不能把任意文本挂到旧事件上。 */
export function transferTavern(table: TavernTable, input: TavernTransfer): TavernReceipt | null {
  const db = getProjectDb()
  if (!db || input.tableId !== table.id || !Array.isArray(input.keys) || !input.keys.length || input.keys.length > 100) {
    throw new Error('Invalid tavern selection')
  }
  const selected = new Set(input.keys)
  const lines = tavernLines(table).filter(line => selected.has(line.key))
  const excerpt = lines.map(line => line.text).join('\n')
  if (!excerpt || lines.length !== input.keys.length || excerpt !== input.excerpt) throw new Error('Invalid tavern excerpt')
  const keys = lines.map(line => line.key)
  const contentHash = hash(excerpt)
  const base = input.target
  const target = base === null ? null : {
    draftId: base.draftId, expectedHash: base.expectedHash, expectedUpdatedAt: base.expectedUpdatedAt,
  }
  if (target && (!Number.isSafeInteger(target.draftId) || target.draftId < 1 || !Number.isSafeInteger(target.expectedUpdatedAt)
    || typeof target.expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(target.expectedHash))) throw new Error('Invalid tavern target')
  const operationId = hash(JSON.stringify(['tavern', table.id, keys, contentHash, target]))
  // 提案和出处在同一作品库内原子提交。先查回执，合并后或草稿再修改后重试仍指向原提案。
  return db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS tavern_receipts (operation TEXT PRIMARY KEY, branch TEXT NOT NULL, receipt TEXT NOT NULL)')
    const previous = db.prepare('SELECT receipt FROM tavern_receipts WHERE operation=?').get(operationId) as { receipt: string } | undefined
    if (previous) return JSON.parse(previous.receipt) as TavernReceipt
    let proposalId = null
    if (target) {
      const draft = DraftRepository.getFull(target.draftId)
      if (!draft || draft.status === 'finalized' || draft.status === 'archived' || draft.updatedAt !== target.expectedUpdatedAt
        || draft.contentHash !== target.expectedHash || hash(draft.content) !== target.expectedHash) return null
      const content = draft.content + tavernAddition(draft.content, excerpt)
      proposalId = RevisionRepository.create({
        baseDraftId: draft.id, revisionIndex: 0, revisionType: 'refine', content,
        wordCount: content.replace(/\s/g, '').length, userPrompt: 'tavern://' + table.id + '/' + operationId,
        source: { operationId, expectedHash: target.expectedHash, expectedUpdatedAt: target.expectedUpdatedAt },
      })
    }
    const receipt = { operationId, tableId: table.id, keys, excerpt, contentHash, target, proposalId }
    db.prepare('INSERT INTO tavern_receipts VALUES (?,?,?)').run(operationId, table.id, JSON.stringify(receipt))
    return receipt
  }).immediate()
}
