import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { chunkText } from '../embedding'
import { tokenizeToSpaceSeparated } from '../chinese-tokenizer'
import { rebuildFileImportIndex } from './file-import-index'

vi.mock('electron', () => ({}))
vi.mock('better-sqlite3', () => ({ default: DatabaseSync }))
vi.mock('../embedding', () => ({ chunkText: vi.fn((text: string) => [text]) }))
vi.mock('../chinese-tokenizer', () => ({ tokenizeToSpaceSeparated: vi.fn((text: string) => text) }))

it('重建让出主线程时旧索引仍可读，切换会话后撤回整个批次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-index-'))
  const path = join(dir, 'index.db')
  const chapter = { chapterId: 'c', number: 1, title: '开篇', content: 'before', revision: 'r1' }
  try {
    await rebuildFileImportIndex(path, [chapter], () => {})
    const read = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try { return db.prepare('SELECT content FROM import_chunks').all() }
      finally { db.close() }
    }
    let current = true
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 10)
    try {
      const task = rebuildFileImportIndex(path, [{ ...chapter, content: 'after', revision: 'r2' }], () => {
        if (!current) throw new Error('closed')
      })
      expect(read()).toEqual([{ content: 'before' }])
      current = false
      await expect(task).rejects.toThrow('closed')
    } finally { clock.mockRestore() }
    expect(read()).toEqual([{ content: 'before' }])
    // 回滚后旧词仍可检索，触发器仍随增量操作清理旧词。
    const db = new DatabaseSync(path)
    try {
      const matches = db.prepare("SELECT rowid FROM import_fts WHERE import_fts MATCH 'before'")
      expect(matches.all()).toHaveLength(1)
      db.exec('DELETE FROM import_chunks')
      expect(matches.all()).toHaveLength(0)
    } finally { db.close() }
    await rebuildFileImportIndex(path, [chapter], () => {})
    expect(await rebuildFileImportIndex(path, [], () => {})).toEqual({ indexed: 0, chunks: 0 })
    expect(read()).toEqual([])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('大批次写入溢出页缓存后，另一连接仍能检索旧词', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-index-large-'))
  const path = join(dir, 'index.db')
  const chapter = { chapterId: 'c', number: 1, title: '开篇', content: 'before', revision: 'r1' }
  try {
    await rebuildFileImportIndex(path, [chapter], () => {})
    // 第二次让出事件循环时，新分块已经写入，事务尚未提交。
    let now = 0
    let checks = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 10)
    try {
      const next = { ...chapter, revision: 'r2', content: 'after'.padEnd(4 * 1024 * 1024) }
      await rebuildFileImportIndex(path, [next], () => {
        if (++checks !== 2) return
        const reader = new DatabaseSync(path, { readOnly: true })
        try {
          expect(reader.prepare("SELECT rowid FROM import_fts WHERE import_fts MATCH 'before'").all()).toHaveLength(1)
        } finally { reader.close() }
      })
      expect(checks).toBeGreaterThanOrEqual(3)
    } finally { clock.mockRestore() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('同章重复分块只分词一次，保留各自序号和跨章标题', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-index-tokens-'))
  const path = join(dir, 'index.db')
  const chapter = { chapterId: 'a', number: 1, title: '开篇', content: '相遇', revision: 'r1' }
  try {
    vi.mocked(chunkText).mockReturnValueOnce(['相遇', '相遇'])
    vi.mocked(tokenizeToSpaceSeparated).mockClear()
    await rebuildFileImportIndex(path, [chapter, { ...chapter, chapterId: 'b', number: 2, title: '重逢' }], () => {})
    expect(tokenizeToSpaceSeparated).toHaveBeenCalledTimes(2)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT ordinal, tokens FROM import_chunks ORDER BY id').all()).toEqual([
        { ordinal: 0, tokens: '开篇\n相遇' }, { ordinal: 1, tokens: '开篇\n相遇' }, { ordinal: 0, tokens: '重逢\n相遇' },
      ])
    } finally { db.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
