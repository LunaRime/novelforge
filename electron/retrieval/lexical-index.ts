import { DatabaseSync } from 'node:sqlite'
import {
  hasIdentity, isEventSequence, type LocatedRetrievalCandidate, type RetrievalScope,
  type StoryBranchRef, type StorySourceRevision, type StorySourceSnapshot,
} from '../../src/core'
import { tokenize } from '../chinese-tokenizer'
import type { IndexedRetrievalChunk } from './chunks'

/** 与代际 manifest 一起固定，修改字典或预分词规则时重新构建。 */
export const LEXICAL_TOKENIZER_VERSION = 'jieba-wasm-2.4.0-nf1-unicode61'
const SCHEMA_VERSION = 1
const QUERY_LENGTH = 1024
const QUERY_TERMS = 48
const MAX_CANDIDATES = 100
const ALIAS_LENGTH = 100

export interface LexicalSearchOptions {
  limit: number
  /** 局部查询的章序下界，未分配章序的公开设定仍由剧情作用域决定。 */
  minimumStorySeq?: number
}

export interface RetrievalEntityAliases {
  entityId: string
  aliases: readonly string[]
}

interface SourceAlias { entityId: string; alias: string }

type SourceEvent = StoryBranchRef & { sourceId: string; sourceEventSeq: number }
type ChunkRow = Omit<IndexedRetrievalChunk, 'storySeq' | 'storyToSeq' | 'revealedAtSeq' | 'povId' | 'planned' | 'entityIds'> & {
  storySeq: number | null
  storyToSeq: number | null
  revealedAtSeq: number | null
  povId: string | null
  planned: number
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS lexical_manifest (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    generation_id TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS source_versions (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_event_seq INTEGER NOT NULL,
    until_event_seq INTEGER,
    revision_id TEXT,
    content_hash TEXT,
    UNIQUE (project_id, branch_id, source_id, source_event_seq)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS source_scope ON source_versions (project_id, branch_id, source_event_seq);

  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY,
    version_id INTEGER NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
    chunk_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    locator TEXT NOT NULL,
    authority TEXT NOT NULL,
    offset_start INTEGER NOT NULL,
    offset_end INTEGER NOT NULL,
    text TEXT NOT NULL,
    story_seq INTEGER,
    story_from_seq INTEGER NOT NULL,
    story_to_seq INTEGER,
    revealed_at_seq INTEGER,
    pov_id TEXT,
    planned INTEGER NOT NULL,
    UNIQUE (version_id, ordinal)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS chunk_identity ON chunks (chunk_id, version_id);
  CREATE INDEX IF NOT EXISTS chunk_lexical_scope ON chunks (
    id, version_id, story_seq, story_from_seq, story_to_seq, revealed_at_seq, pov_id, planned, chunk_id
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS chunk_terms USING fts5(title, body, tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS delete_chunk_terms AFTER DELETE ON chunks BEGIN
    DELETE FROM chunk_terms WHERE rowid = old.id;
  END;

  CREATE TABLE IF NOT EXISTS chunk_entities (
    chunk_rowid INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (chunk_rowid, entity_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS chunks_by_entity ON chunk_entities(entity_id, chunk_rowid);

  CREATE TABLE IF NOT EXISTS source_aliases (
    version_id INTEGER NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
    entity_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    PRIMARY KEY (version_id, entity_id, alias)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS branch_aliases (
    project_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    PRIMARY KEY (project_id, branch_id, entity_id, alias)
  ) STRICT, WITHOUT ROWID;
`

const SOURCE_SCOPE = `
  v.project_id = :projectId AND v.branch_id = :storyBranchId
  AND v.source_event_seq <= :sourceWatermark
  AND (v.until_event_seq IS NULL OR v.until_event_seq > :sourceWatermark)
`
const ELIGIBLE = `
  ${SOURCE_SCOPE}
  AND c.story_from_seq <= :acceptedThroughSeq
  AND (c.story_seq IS NULL OR c.story_seq <= :acceptedThroughSeq)
  AND (c.story_to_seq IS NULL OR c.story_to_seq > :acceptedThroughSeq)
  AND (c.revealed_at_seq IS NULL OR c.revealed_at_seq <= :acceptedThroughSeq)
  AND (c.pov_id IS NULL OR c.pov_id = :povId)
  AND (c.planned = 0 OR :includePlanned = 1)
`
const LOCAL = '(c.story_seq IS NULL OR c.story_seq >= :minimumStorySeq)'
const JOINED_CHUNKS = 'chunks c JOIN source_versions v ON v.id = c.version_id'
const CHUNK_COLUMNS = `
  v.project_id AS projectId, v.branch_id AS storyBranchId,
  v.source_id AS sourceId, v.source_event_seq AS sourceEventSeq,
  v.revision_id AS revisionId, v.content_hash AS contentHash,
  c.chunk_id AS chunkId, c.ordinal, c.kind, c.title, c.locator, c.authority,
  c.offset_start AS offsetStart, c.offset_end AS offsetEnd, c.text,
  c.story_seq AS storySeq, c.story_from_seq AS storyFromSeq, c.story_to_seq AS storyToSeq,
  c.revealed_at_seq AS revealedAtSeq, c.pov_id AS povId, c.planned
`
const ENTITIES_COLUMN = `(
  SELECT json_group_array(e.entity_id ORDER BY e.entity_id) FROM chunk_entities e WHERE e.chunk_rowid = c.id
) AS entities`

/** 应用一致的规范化和 jieba 字典，再交给 unicode61 建立倒排词项。 */
function terms(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const tokens = tokenize(normalized)
  if (tokens.length === 0 && /[\p{L}\p{N}]/u.test(normalized)) {
    throw new Error('Retrieval tokenizer is unavailable')
  }
  return tokens.flatMap(token => token.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [])
}

function normalizeAlias(text: string) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
}

function isWordChar(char: string | undefined) {
  return char !== undefined && /[\p{L}\p{N}\p{M}]/u.test(char) && !/\p{Script=Han}/u.test(char)
}

function matchesAlias(query: string, alias: string) {
  // 汉语别名可以在连续句子中出现，拉丁和西里尔字母仍须完整单词。
  const chars = Array.from(alias)
  const leftBound = isWordChar(chars[0])
  const rightBound = isWordChar(chars.at(-1))
  for (let found = query.indexOf(alias); found !== -1; found = query.indexOf(alias, found + 1)) {
    const before = Array.from(query.slice(0, found)).at(-1)
    const after = String.fromCodePoint(query.codePointAt(found + alias.length) ?? 0)
    if ((!leftBound || !isWordChar(before)) && (!rightBound || !isWordChar(after))) return 1
  }
  return 0
}

function sourceParams(scope: StorySourceSnapshot) {
  return { projectId: scope.projectId, storyBranchId: scope.storyBranchId, sourceWatermark: scope.sourceWatermark }
}

function validScope(scope: StorySourceSnapshot) {
  return hasIdentity(scope.projectId) && hasIdentity(scope.storyBranchId) && isEventSequence(scope.sourceWatermark)
}

function evidenceParams(scope: RetrievalScope) {
  return {
    ...sourceParams(scope), acceptedThroughSeq: scope.acceptedThroughSeq,
    povId: hasIdentity(scope.povId) ? scope.povId : null, includePlanned: Number(scope.includePlanned === true),
  }
}

function searchParams(scope: RetrievalScope, options: LexicalSearchOptions) {
  const minimumStorySeq = options.minimumStorySeq ?? 0
  if (!validScope(scope) || !isEventSequence(scope.acceptedThroughSeq) || !isEventSequence(minimumStorySeq)
    || !Number.isSafeInteger(options.limit) || options.limit <= 0) return
  return { ...evidenceParams(scope), minimumStorySeq, limit: Math.min(options.limit, MAX_CANDIDATES) }
}

function fromRow(row: ChunkRow): IndexedRetrievalChunk {
  return {
    ...row, storySeq: row.storySeq ?? undefined, storyToSeq: row.storyToSeq ?? undefined,
    revealedAtSeq: row.revealedAtSeq ?? undefined, povId: row.povId ?? undefined, planned: row.planned === 1,
  }
}

/** 建造器传入已授权代际目录中的 lexical.db；库只保存可重建的投影。 */
export class LexicalIndex {
  private readonly db: DatabaseSync

  constructor(databasePath: string, private readonly generationId: string, options: { readOnly?: boolean } = {}) {
    if (!hasIdentity(generationId)) throw new Error('Missing retrieval generation')
    this.db = new DatabaseSync(databasePath, { readOnly: options.readOnly, enableForeignKeyConstraints: true })
    try {
      this.db.exec('PRAGMA busy_timeout = 5000')
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version
      if (version === 0 && !options.readOnly) {
        this.transaction(() => {
          this.db.exec(SCHEMA)
          this.db.prepare('INSERT OR IGNORE INTO lexical_manifest VALUES (1, ?)').run(generationId)
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        })
      } else if (version !== SCHEMA_VERSION) {
        throw new Error('Unsupported lexical index schema')
      }
      if (this.db.prepare('SELECT generation_id FROM lexical_manifest WHERE singleton = 1').get()?.generation_id !== generationId) {
        throw new Error('Lexical index belongs to a different generation')
      }
      this.db.function('matches_alias', { deterministic: true }, (query, alias) => matchesAlias(String(query), String(alias)))
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close() {
    if (this.db.isOpen) this.db.close()
  }

  private transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  private installVersion(source: SourceEvent, revisionId: string | null, contentHash: string | null): number {
    const { projectId, storyBranchId, sourceId, sourceEventSeq } = source
    if (!hasIdentity(projectId) || !hasIdentity(storyBranchId) || !hasIdentity(sourceId) || !isEventSequence(sourceEventSeq)) {
      throw new Error('Invalid retrieval source event')
    }
    const identity = [projectId, storyBranchId, sourceId] as const
    const existing = this.db.prepare(`
      SELECT id, revision_id, content_hash FROM source_versions
      WHERE project_id = ? AND branch_id = ? AND source_id = ? AND source_event_seq = ?
    `).get(...identity, sourceEventSeq)
    if (existing) {
      if (existing.revision_id !== revisionId || existing.content_hash !== contentHash) throw new Error('Conflicting retrieval source event')
      return Number(existing.id)
    }

    // 从任一端重放都保留半开来源区间，过时的写入不能重新激活旧版本。
    const next = this.db.prepare(`
      SELECT MIN(source_event_seq) AS sequence FROM source_versions
      WHERE project_id = ? AND branch_id = ? AND source_id = ? AND source_event_seq > ?
    `).get(...identity, sourceEventSeq)?.sequence ?? null
    this.db.prepare(`
      UPDATE source_versions SET until_event_seq = ?
      WHERE id = (
        SELECT id FROM source_versions WHERE project_id = ? AND branch_id = ? AND source_id = ?
          AND source_event_seq < ? ORDER BY source_event_seq DESC LIMIT 1
      )
    `).run(sourceEventSeq, ...identity, sourceEventSeq)
    return Number(this.db.prepare(`
      INSERT INTO source_versions (project_id, branch_id, source_id, source_event_seq, until_event_seq, revision_id, content_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(...identity, sourceEventSeq, next, revisionId, contentHash).lastInsertRowid)
  }

  replaceSource(source: StorySourceRevision, chunks: readonly IndexedRetrievalChunk[], aliases: readonly SourceAlias[] = []) {
    if (!hasIdentity(source.revisionId) || !hasIdentity(source.contentHash)) throw new Error('Invalid retrieval source revision')
    const prepared = chunks.map(chunk => {
      if (chunk.projectId !== source.projectId || chunk.storyBranchId !== source.storyBranchId || chunk.sourceId !== source.sourceId
        || chunk.sourceEventSeq !== source.sourceEventSeq || chunk.revisionId !== source.revisionId || chunk.contentHash !== source.contentHash
        || !hasIdentity(chunk.chunkId) || !isEventSequence(chunk.ordinal)
        || !isEventSequence(chunk.offsetStart) || !isEventSequence(chunk.offsetEnd)
        || chunk.offsetEnd <= chunk.offsetStart || chunk.text.length !== chunk.offsetEnd - chunk.offsetStart
        || !isEventSequence(chunk.storyFromSeq)
        || [chunk.storySeq, chunk.storyToSeq, chunk.revealedAtSeq].some(seq => seq !== undefined && !isEventSequence(seq))
        || (chunk.povId !== undefined && !hasIdentity(chunk.povId))) throw new Error('Invalid retrieval chunk')
      return { chunk, titleTerms: terms(chunk.title).join(' '), bodyTerms: terms(chunk.text).join(' ') }
    })

    this.transaction(() => {
      const versionId = this.installVersion(source, source.revisionId, source.contentHash)
      // 同一事件重试时整批替换，触发器在同一事务删除旧倒排记录。
      this.db.prepare('DELETE FROM chunks WHERE version_id = ?').run(versionId)
      this.db.prepare('DELETE FROM source_aliases WHERE version_id = ?').run(versionId)
      const insertChunk = this.db.prepare(`
        INSERT INTO chunks (
          version_id, chunk_id, ordinal, kind, title, locator, authority,
          offset_start, offset_end, text, story_seq, story_from_seq, story_to_seq, revealed_at_seq, pov_id, planned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertTerms = this.db.prepare('INSERT INTO chunk_terms (rowid, title, body) VALUES (?, ?, ?)')
      const insertEntity = this.db.prepare('INSERT OR IGNORE INTO chunk_entities VALUES (?, ?)')
      const insertAlias = this.db.prepare('INSERT OR IGNORE INTO source_aliases VALUES (?, ?, ?)')
      for (const { chunk, titleTerms, bodyTerms } of prepared) {
        const rowId = insertChunk.run(
          versionId, chunk.chunkId, chunk.ordinal, chunk.kind, chunk.title, chunk.locator, chunk.authority,
          chunk.offsetStart, chunk.offsetEnd, chunk.text, chunk.storySeq ?? null, chunk.storyFromSeq,
          chunk.storyToSeq ?? null, chunk.revealedAtSeq ?? null, chunk.povId ?? null, Number(chunk.planned === true),
        ).lastInsertRowid
        insertTerms.run(rowId, titleTerms, bodyTerms)
        for (const entityId of chunk.entityIds ?? []) if (hasIdentity(entityId)) insertEntity.run(rowId, entityId)
      }
      for (const entry of aliases) {
        const alias = normalizeAlias(entry.alias)
        if (hasIdentity(entry.entityId) && alias.length > 0 && alias.length <= ALIAS_LENGTH) {
          insertAlias.run(versionId, entry.entityId, alias)
        }
      }
    })
  }

  withdrawSource(source: SourceEvent) {
    this.transaction(() => this.installVersion(source, null, null))
  }

  replaceEntityAliases(scope: StoryBranchRef, entities: readonly RetrievalEntityAliases[]) {
    if (!hasIdentity(scope.projectId) || !hasIdentity(scope.storyBranchId)) throw new Error('Invalid retrieval alias scope')
    this.transaction(() => {
      this.db.prepare('DELETE FROM branch_aliases WHERE project_id = ? AND branch_id = ?').run(scope.projectId, scope.storyBranchId)
      const insert = this.db.prepare('INSERT OR IGNORE INTO branch_aliases VALUES (?, ?, ?, ?)')
      for (const { entityId, aliases } of entities) {
        if (!hasIdentity(entityId)) continue
        for (const rawAlias of aliases) {
          const alias = normalizeAlias(rawAlias)
          if (alias.length > 0 && alias.length <= ALIAS_LENGTH) insert.run(scope.projectId, scope.storyBranchId, entityId, alias)
        }
      }
    })
  }

  searchLexical(query: string, scope: RetrievalScope, options: LexicalSearchOptions): (LocatedRetrievalCandidate & { lexicalScore: number })[] {
    const params = searchParams(scope, options)
    if (!params) return []
    // 语法只由分词后的字面词组成，MATCH 整体仍作为绑定参数传入。
    const match = [...new Set(terms(query.slice(0, QUERY_LENGTH)))].slice(0, QUERY_TERMS).map(term => `"${term}"`).join(' OR ')
    if (!match) return []
    // 先用覆盖索引核对作用域并排序，再回表读取命中的正文与定位。
    const rows = this.db.prepare(`
      WITH scored AS MATERIALIZED (
        SELECT c.id, c.chunk_id, v.source_id, bm25(chunk_terms, 2.0, 1.0) AS lexicalScore
        FROM chunk_terms CROSS JOIN chunks c INDEXED BY chunk_lexical_scope ON c.id = chunk_terms.rowid
        CROSS JOIN source_versions v ON v.id = c.version_id
        WHERE chunk_terms MATCH :match AND ${ELIGIBLE} AND ${LOCAL}
      ), ranked AS MATERIALIZED (
        SELECT id, chunk_id, lexicalScore,
          row_number() OVER (PARTITION BY source_id ORDER BY lexicalScore ASC, chunk_id ASC) AS source_rank
        FROM scored
      ), selected AS MATERIALIZED (
        SELECT id, lexicalScore FROM ranked WHERE source_rank<=2 ORDER BY lexicalScore ASC, chunk_id ASC LIMIT :limit
      )
      SELECT ${CHUNK_COLUMNS}, r.lexicalScore
      FROM ${JOINED_CHUNKS} JOIN selected r ON c.id = r.id
      ORDER BY r.lexicalScore ASC, c.chunk_id ASC
    `).all({ ...params, match }) as unknown as (ChunkRow & { lexicalScore: number })[]
    return rows.map(row => ({ ...fromRow(row), generationId: this.generationId, channel: 'lexical', lexicalScore: row.lexicalScore }))
  }

  searchEntities(query: string, entityIds: readonly string[], scope: RetrievalScope, options: LexicalSearchOptions): LocatedRetrievalCandidate[] {
    const params = searchParams(scope, options)
    if (!params) return []
    const aliasQuery = normalizeAlias(query.slice(0, QUERY_LENGTH))
    const explicitIds = JSON.stringify([...new Set(entityIds.filter(hasIdentity))].slice(0, MAX_CANDIDATES))
    if (!aliasQuery && explicitIds === '[]') return []
    const rows = this.db.prepare(`
      WITH aliases AS (
        SELECT entity_id, alias FROM branch_aliases WHERE project_id = :projectId AND branch_id = :storyBranchId
          AND matches_alias(:aliasQuery, alias)
        UNION
        SELECT a.entity_id, a.alias FROM source_aliases a WHERE matches_alias(:aliasQuery, a.alias) AND EXISTS (
          SELECT 1 FROM ${JOINED_CHUNKS}
          JOIN chunk_entities e ON e.chunk_rowid = c.id AND e.entity_id = a.entity_id
          WHERE c.version_id = a.version_id AND ${ELIGIBLE}
        )
      ), matching_entities AS (
        SELECT MIN(entity_id) AS entity_id FROM aliases GROUP BY alias HAVING COUNT(DISTINCT entity_id) = 1
        UNION
        SELECT value FROM json_each(:explicitIds)
      ), linked_chunks AS MATERIALIZED (
        SELECT DISTINCT e.chunk_rowid
        FROM matching_entities m CROSS JOIN chunk_entities e ON e.entity_id = m.entity_id
      ), ranked AS MATERIALIZED (
        SELECT c.id, c.story_seq, c.chunk_id,
          row_number() OVER (PARTITION BY v.source_id ORDER BY c.chunk_id ASC) AS source_rank
        FROM linked_chunks l CROSS JOIN chunks c ON c.id = l.chunk_rowid
        CROSS JOIN source_versions v ON v.id = c.version_id
        WHERE ${ELIGIBLE} AND ${LOCAL}
      ), selected AS MATERIALIZED (
        SELECT id FROM ranked WHERE source_rank<=2 ORDER BY story_seq DESC NULLS LAST, chunk_id ASC LIMIT :limit
      )
      SELECT ${CHUNK_COLUMNS} FROM ${JOINED_CHUNKS} JOIN selected r ON c.id = r.id
      ORDER BY c.story_seq DESC NULLS LAST, c.chunk_id ASC
    `).all({ ...params, aliasQuery, explicitIds }) as unknown as ChunkRow[]
    return rows.map(row => ({ ...fromRow(row), generationId: this.generationId, channel: 'entity' }))
  }

  /** 只有整个查询是唯一的作者登记别名时，实体命中可单独支撑查找。 */
  hasExactEntityAlias(query: string, scope: RetrievalScope): boolean {
    const alias = normalizeAlias(query)
    if (!alias || alias.length > ALIAS_LENGTH || !validScope(scope)) return false
    const row = this.db.prepare(`SELECT count(DISTINCT entity_id) AS owners FROM branch_aliases
      WHERE project_id=? AND branch_id=? AND alias=?`).get(scope.projectId, scope.storyBranchId, alias)
    return row?.owners === 1
  }

  private readChunks(scope: RetrievalScope, filter: string, parameters: Record<string, number | string>, from = JOINED_CHUNKS) {
    if (!validScope(scope) || !isEventSequence(scope.acceptedThroughSeq)) return []
    const rows = this.db.prepare(`
      SELECT ${CHUNK_COLUMNS}, ${ENTITIES_COLUMN} FROM ${from}
      WHERE ${ELIGIBLE} AND ${filter} ORDER BY c.ordinal
    `).all({ ...evidenceParams(scope), ...parameters }) as unknown as (ChunkRow & { entities: string })[]
    return rows.map(({ entities, ...row }) => ({ ...fromRow(row), entityIds: JSON.parse(entities) as string[] }))
  }

  getChunk(chunkId: string, scope: RetrievalScope): IndexedRetrievalChunk | undefined {
    return this.readChunks(scope, 'c.chunk_id = :chunkId', { chunkId },
      'chunks c INDEXED BY chunk_identity CROSS JOIN source_versions v ON v.id = c.version_id')[0]
  }

  getAdjacent(chunkId: string, scope: RetrievalScope) {
    const anchor = this.getChunk(chunkId, scope)
    if (!anchor) return []
    return this.readChunks(scope, `
      v.source_id = :sourceId AND v.source_event_seq = :eventSeq
      AND c.ordinal BETWEEN :before AND :after AND c.ordinal <> :ordinal
    `, { sourceId: anchor.sourceId, eventSeq: anchor.sourceEventSeq, before: anchor.ordinal - 1, after: anchor.ordinal + 1, ordinal: anchor.ordinal })
  }

  getSourceChunks(sourceId: string, scope: RetrievalScope) {
    return this.readChunks(scope, 'v.source_id = :sourceId', { sourceId })
  }

  counts(scope: StorySourceSnapshot): { sources: number; chunks: number } {
    if (!validScope(scope)) return { sources: 0, chunks: 0 }
    const counts = this.db.prepare(`
      SELECT COUNT(DISTINCT v.id) AS sources, COUNT(c.id) AS chunks
      FROM source_versions v LEFT JOIN chunks c ON c.version_id = v.id
      WHERE ${SOURCE_SCOPE} AND v.revision_id IS NOT NULL
    `).get(sourceParams(scope))
    return { sources: Number(counts?.sources), chunks: Number(counts?.chunks) }
  }
}
