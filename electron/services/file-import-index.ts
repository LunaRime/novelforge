import { setImmediate as yieldToIO } from 'node:timers/promises'
import Database from 'better-sqlite3'
import type { FileImportExcerpt, ProjectChannels } from '../../src/shared/ipc-channels'
import { tokenizeToSpaceSeparated } from '../chinese-tokenizer'
import { chunkText } from '../embedding'

type ImportSource = ProjectChannels['project:file-editor-import-source']['return']
type IndexResult = ProjectChannels['project:file-editor-index-import']['return']

export const fileImportIndexPath = '.novelforge/file-import-index.v1.db'

const inferenceTerms = ['世界观', '世界', '主角', '冲突', '叙事', '力量', 'world', 'protagonist', 'conflict', 'power',
  'мир', 'герой', 'конфликт', 'сила'].map(term => `"${term}"`).join(' OR ')

export function readImportInferenceContext(path: string, source: ImportSource): ProjectChannels['project:file-editor-import-inference']['return'] {
  const { projectId, chapters } = source
  const revisions = chapters.map(({ chapterId, revision }) => ({ chapterId, revision }))
  if (!chapters.length) throw new Error('No published chapters to infer')
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    // 在相关性排序和截取前同时限定章 ID 与发布 revision，旧分块和其他批次不进入模型上下文。
    const excerpts = db.prepare(`
      SELECT c.chapter_number AS number, substr(c.title, 1, 240) AS title, substr(c.content, 1, 1000) AS content
      FROM import_fts
      JOIN import_chunks c ON c.id = import_fts.rowid
      JOIN json_each(?) s ON json_extract(s.value, '$.chapterId') = c.chapter_id
        AND json_extract(s.value, '$.revision') = c.revision
      WHERE import_fts MATCH ?
      ORDER BY import_fts.rank, c.chapter_number, c.ordinal
      LIMIT 6
    `).all(JSON.stringify(revisions), inferenceTerms) as FileImportExcerpt[]
    // 首、中、末各保留一个正文样本，全文索引没有关键词命中时仍有上下文。
    const samples = [...new Set([0, Math.floor(chapters.length / 2), chapters.length - 1])].map(index => {
      const { number, title, content } = chapters[index]
      return { number, title: title.slice(0, 240), content: content.slice(0, 2000) }
    })
    return { projectId, revisions, samples, excerpts }
  } finally { db.close() }
}

export async function indexImportedChapters(path: string, chapters: ImportSource['chapters'], assertCurrent: () => void): Promise<IndexResult> {
  if (!chapters.length) return { indexed: 0, chunks: 0 }
  return writeIndex(path, chapters, 'batch', assertCurrent)
}

export async function rebuildFileImportIndex(path: string, chapters: ImportSource['chapters'], assertCurrent: () => void): Promise<IndexResult> {
  return writeIndex(path, chapters, 'project', assertCurrent)
}

async function writeIndex(path: string, chapters: ImportSource['chapters'], scope: 'batch' | 'project',
  assertCurrent: () => void): Promise<IndexResult> {
  // 调用方持有章节写锁，连接只属于本次任务。让出事件循环不提交半成品，撤销会话则回滚。
  // 一次前台读取需依次完成多次文件身份校验，每次异步等待都可能叠加一整个时间片。
  const sliceMs = 0.5
  let deadline = performance.now() + sliceMs
  const pause = async () => {
    await yieldToIO()
    assertCurrent()
    deadline = performance.now() + sliceMs
  }
  const db = new Database(path)
  try {
    // 派生库的分块与全文索引用同一事务提交。失败时保留上一版可检索的数据。
    // 回滚日志模式下，大批次刷出脏页会占用排他锁，阻塞同一线程上的前台检索。
    // 仅派生索引使用 WAL，辅助文件由 checkedImportIndexPath 一并核验。
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS import_chunks (
          id INTEGER PRIMARY KEY, chapter_id TEXT NOT NULL, chapter_number INTEGER NOT NULL,
          revision TEXT NOT NULL, title TEXT NOT NULL, ordinal INTEGER NOT NULL,
          content TEXT NOT NULL, tokens TEXT NOT NULL, UNIQUE(chapter_id, ordinal)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS import_fts USING fts5(tokens, content='import_chunks', content_rowid='id');
        CREATE TRIGGER IF NOT EXISTS import_chunks_insert AFTER INSERT ON import_chunks BEGIN
          INSERT INTO import_fts(rowid, tokens) VALUES (new.id, new.tokens);
        END;
      `)
      if (scope === 'project') {
        // 全量重建时一次清空 FTS5 外部内容索引，避免逐条重新分词删除。
        // 仅在同一事务内暂停删除触发器，失败回滚时旧分块、索引与触发器一起恢复。
        db.exec(`
          DROP TRIGGER IF EXISTS import_chunks_delete;
          INSERT INTO import_fts(import_fts) VALUES ('delete-all');
          DELETE FROM import_chunks;
        `)
        if (performance.now() >= deadline) await pause()
      }
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS import_chunks_delete AFTER DELETE ON import_chunks BEGIN
          INSERT INTO import_fts(import_fts, rowid, tokens) VALUES ('delete', old.id, old.tokens);
        END;
      `)
      const remove = scope === 'batch' ? db.prepare('DELETE FROM import_chunks WHERE chapter_id = ?') : undefined
      const insert = db.prepare(`INSERT INTO import_chunks (chapter_id, chapter_number, revision, title, ordinal, content, tokens)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
      let chunks = 0
      for (const chapter of chapters) {
        remove?.run(chapter.chapterId)
        // 同章标题固定，只复用正文完全一致的分词结果。限制临时引用，换章即释放。
        const tokenized = new Map<string, string>()
        for (const [ordinal, content] of chunkText(chapter.content, 500, 50).entries()) {
          const searchable = `${chapter.title}\n${content}`
          let tokens = tokenized.get(content)
          if (tokens === undefined) {
            tokens = tokenizeToSpaceSeparated(searchable)
            if (tokens && tokenized.size < 64 && tokens.length <= 4096) tokenized.set(content, tokens)
          }
          insert.run(chapter.chapterId, chapter.number, chapter.revision, chapter.title, ordinal, content, tokens || searchable)
          chunks++
          if (performance.now() >= deadline) await pause()
        }
      }
      assertCurrent()
      db.exec('COMMIT')
      return { indexed: chapters.length, chunks }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally { db.close() }
}
