import type { DatabaseSync } from 'node:sqlite'
import type { Receipt } from '../../src/shared/publication-submit'
import type { MemorySourceReader } from './memory-source-reader'
import type { MemorySourceChange } from './memory-source-journal'

/** 只读已提交来源的最新事件。正文在发送前还须从原项目再次核验。 */
export async function finalized(reader: MemorySourceReader, numbers: number[]) {
  if (!Array.isArray(numbers) || !numbers.length || numbers.length > 50 || new Set(numbers).size !== numbers.length
    || numbers.some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error('range')
  let cursor: number | null = 0
  while (cursor !== null) cursor = (await reader.reconcile(cursor, 200)).next
  const latest = new Map<number, MemorySourceChange>()
  let after = 0
  for (;;) {
    const page = await reader.listChanges(after, 200)
    for (const change of page) {
      after = change.sourceEventSeq
      if (numbers.includes(change.storySeq)) latest.set(change.storySeq, change)
    }
    if (page.length < 200) break
  }
  let size = 0
  const items = []
  for (const chapter of numbers) {
    const change = latest.get(chapter)
    if (change?.kind !== 'accepted') throw new Error('changed')
    const title = (await reader.publicationTitle?.(chapter))?.trim() || String(chapter)
    const body = await reader.readCurrent(change)
    if (!body?.trim()) throw new Error('changed')
    size += Buffer.byteLength(body)
    if (size > 8_000_000 || title.length > 512) throw new Error('range')
    items.push({ chapter, title, body, change })
  }
  return items
}

/** 追加回执保留退稿前的状态。正文、密钥和本机文件路径均不入账。 */
export function submissionLedger(db: DatabaseSync, atomic: <T>(work: () => T) => T) {
  function latest(id: string) {
    const row = db.prepare('SELECT data FROM submissions WHERE id=? ORDER BY seq DESC LIMIT 1').get(id)
    return row ? JSON.parse(String(row.data)) as Receipt : undefined
  }
  function append(receipt: Receipt) {
    db.prepare('INSERT INTO submissions(id,data) VALUES (?,?)').run(receipt.id, JSON.stringify({ ...receipt, at: Date.now() }))
  }
  return {
    latest, append,
    /** 不受界面最近 500 条限制，避免换封面或升级状态时重复创建同版章节。 */
    related(item: Receipt) {
      return db.prepare(`SELECT data FROM submissions WHERE json_extract(data,'$.target')=?
        AND json_extract(data,'$.chapter')=? AND json_extract(data,'$.revision')=?
        AND json_extract(data,'$.hash')=? AND json_extract(data,'$.title')=?
        AND seq IN (SELECT MAX(seq) FROM submissions GROUP BY id) ORDER BY seq DESC`)
        .all(item.target, item.chapter, item.revision, item.hash, item.title).map(row => JSON.parse(String(row.data)) as Receipt)
    },
    history: () => db.prepare('SELECT data FROM submissions ORDER BY seq DESC LIMIT 500').all()
      .map(row => JSON.parse(String(row.data)) as Receipt),
    queue(items: Receipt[]) {
      atomic(() => { for (const item of items) if (!latest(item.id)) append({ ...item, state: 'queued' }) })
    },
    /** 先持久化不确定状态，再发请求。进程退出后只有明确核实未送达才能再发。 */
    claim(item: Receipt, retry: boolean) {
      return atomic(() => {
        const old = latest(item.id)
        if (old?.state === 'check' && !retry) throw new Error('check')
        if (old?.state !== 'queued' && old?.state !== 'check') return false
        append({ ...item, state: 'check' })
        return true
      })
    },
    exported(items: Receipt[]) {
      atomic(() => { for (const item of items) append({ ...item, state: 'exported' }) })
    },
  }
}
