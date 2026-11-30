import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Bool, Field, FixedSizeList, Float32, Float64, Schema, Utf8 } from 'apache-arrow'
import type * as LanceDB from '@lancedb/lancedb'
import { admitsRetrievalCandidate, hasIdentity, isEventSequence, type EmbeddingSpaceId, type RetrievalScope, type StoryBranchRef } from '../../src/core'
import { identifyEmbeddingSpace, type EmbeddingSpaceDescriptor } from '../embedding-space'
import type { EmbeddingFailure, RetrievalEmbedding } from './vector-embedding'

type Metric = EmbeddingSpaceDescriptor['distanceMetric']
type DistanceUnit = 'squared-l2' | 'euclidean' | 'cosine-distance' | 'one-minus-dot'

// 由锁定的 LanceDB 0.27.2 原生测试确认：L2 是平方距离，dot 返回 1 - dot。
const LANCE_DISTANCE_UNITS: Record<Metric, DistanceUnit> = {
  l2: 'squared-l2',
  cosine: 'cosine-distance',
  dot: 'one-minus-dot',
}

export function unitVectorCosine({ unit, value }: { unit: DistanceUnit; value: number }): number | null {
  const cosine = unit === 'squared-l2' ? 1 - value / 2
    : unit === 'euclidean' ? 1 - value * value / 2
      : 1 - value
  // Float32 计算误差可以把结果推到边界外，明显越界则拒绝使用。
  if (!Number.isFinite(cosine) || value < -1e-5 || cosine < -1 - 1e-5 || cosine > 1 + 1e-5) return null
  return Math.max(-1, Math.min(1, cosine))
}

interface ChunkIdentity {
  chunkId: string
  sourceId: string
  revisionId: string
}

export interface VectorIndexChunk extends ChunkIdentity, StoryBranchRef {
  text: string
  sourceEventSeq: number
  storySeq?: number
  storyFromSeq: number
  storyToSeq?: number
  revealedAtSeq?: number
  povId?: string
  planned?: boolean
}

export interface VectorSearchOptions {
  diversifySources?: boolean
  limit: number
  minimumStorySeq?: number
  maximumStorySeq?: number
  eligible?: readonly ChunkIdentity[]
}

export interface VectorHit extends ChunkIdentity {
  vectorDistance: number
  cosineSimilarity: number
}

export type VectorDegradedReason = EmbeddingFailure | 'embedding-space-unavailable' | 'vector-index-unavailable'

export interface VectorIndex {
  readonly spaceId: EmbeddingSpaceId
  add(chunks: readonly VectorIndexChunk[]): Promise<{
    indexed: number
    failed: Array<{ chunkId: string; reason: EmbeddingFailure | 'invalid-chunk' }>
  }>
  search(query: string, scope: RetrievalScope, options: VectorSearchOptions): Promise<{
    hits: VectorHit[]
    degradedReason?: VectorDegradedReason
  }>
  removeSource(source: StoryBranchRef & { sourceId: string }, preserveRevisionId?: string): Promise<void>
  compact(): Promise<void>
  close(): void
}

const VECTOR_SCHEMA_VERSION = '1'
const RESULT_COLUMNS = [
  'chunkId', 'sourceId', 'revisionId', 'projectId', 'storyBranchId', 'sourceEventSeq',
  'storyFromSeq', 'storyToSeq', 'revealedAtSeq', 'povId', 'planned', '_distance',
]

function buildSchema(dimensions: number, spaceId: EmbeddingSpaceId): Schema {
  return new Schema([
    ...['rowKey', 'branchKey', 'sourceKey', 'revisionKey', 'chunkId', 'sourceId', 'revisionId', 'projectId', 'storyBranchId']
      .map(key => new Field(key, new Utf8(), false)),
    new Field('sourceEventSeq', new Float64(), false),
    new Field('storySeq', new Float64(), true),
    new Field('storyFromSeq', new Float64(), false),
    new Field('storyToSeq', new Float64(), true),
    new Field('revealedAtSeq', new Float64(), true),
    new Field('povId', new Utf8(), true),
    new Field('povKey', new Utf8(), true),
    new Field('planned', new Bool(), false),
    new Field('vector', new FixedSizeList(dimensions, new Field('item', new Float32(), false)), false),
  ], new Map([['schemaVersion', VECTOR_SCHEMA_VERSION], ['spaceId', spaceId]]))
}

// LanceDB 的 where 只接受 SQL 表达式。用散列匹配任意字符串 ID，原始身份仍保留供回源。
function identityKey(...fields: string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function rowKey(branch: StoryBranchRef, row: ChunkIdentity): string {
  return identityKey(branch.projectId, branch.storyBranchId, row.sourceId, row.revisionId, row.chunkId)
}

function validChunk(chunk: VectorIndexChunk): boolean {
  return [chunk.chunkId, chunk.sourceId, chunk.revisionId, chunk.projectId, chunk.storyBranchId].every(hasIdentity)
    && isEventSequence(chunk.sourceEventSeq) && isEventSequence(chunk.storyFromSeq)
    && (chunk.storySeq === undefined || isEventSequence(chunk.storySeq))
    && (chunk.storyToSeq === undefined || (isEventSequence(chunk.storyToSeq) && chunk.storyToSeq > chunk.storyFromSeq))
    && (chunk.revealedAtSeq === undefined || isEventSequence(chunk.revealedAtSeq))
    && (chunk.povId === undefined || hasIdentity(chunk.povId))
}

function scopeFilter(scope: RetrievalScope, options: VectorSearchOptions, eligible?: ReadonlySet<string>): string {
  const through = scope.acceptedThroughSeq
  const conditions = [
    `branchKey = '${identityKey(scope.projectId, scope.storyBranchId)}'`,
    `sourceEventSeq <= ${scope.sourceWatermark}`,
    `storyFromSeq <= ${through}`,
    `(storySeq IS NULL OR storySeq <= ${through})`,
    `(storyToSeq IS NULL OR storyToSeq > ${through})`,
    `(revealedAtSeq IS NULL OR revealedAtSeq <= ${through})`,
    scope.povId ? `(povKey IS NULL OR povKey = '${identityKey(scope.povId)}')` : 'povKey IS NULL',
  ]
  if (scope.includePlanned !== true) conditions.push('planned = false')
  if (options.minimumStorySeq !== undefined) conditions.push(`(storySeq IS NULL OR storySeq >= ${options.minimumStorySeq})`)
  if (options.maximumStorySeq !== undefined) conditions.push(`(storySeq IS NULL OR storySeq <= ${options.maximumStorySeq})`)
  if (eligible) conditions.push(`rowKey IN (${[...eligible].map(key => `'${key}'`).join(',')})`)
  return conditions.join(' AND ')
}

/** 只打开一代中的一个已知空间，表名和 Arrow 元数据同时校验身份。 */
export async function openVectorIndex(
  generationDirectory: string,
  embedding: RetrievalEmbedding,
  options?: { readOnly?: boolean },
): Promise<VectorIndex> {
  const { spaceId, descriptor } = embedding
  if (identifyEmbeddingSpace(descriptor) !== spaceId) throw new Error('Invalid retrieval vector space')
  // 原生引擎还会在表目录内追加数据文件名。缩短路径，表身份仍以完整空间散列核验。
  const spacePrefix = 'embedding-v1:'.length
  const tableName = `v_${spaceId.slice(spacePrefix, spacePrefix + 16)}`
  const directory = join(generationDirectory, 'lancedb')
  if (options?.readOnly && !(await stat(directory)).isDirectory()) throw new Error('Missing retrieval vector directory')
  // 原生模块在需要读写向量代际时加载，启动与词法检索无需加载它。
  const lancedb = await import('@lancedb/lancedb')
  const db = await lancedb.connect(directory, { readConsistencyInterval: 0 })
  let table: LanceDB.Table | undefined
  try {
    // 追平期间会重复打开同一暂存表，沿用 LanceDB 持久化后的 Arrow schema。
    table = options?.readOnly || (await db.tableNames()).includes(tableName)
      ? await db.openTable(tableName)
      : await db.createEmptyTable(tableName, buildSchema(descriptor.dimensions, spaceId))
    const schema = await table.schema()
    const vector = schema.fields.find(field => field.name === 'vector')?.type as { listSize?: number } | undefined
    if (schema.metadata.get('spaceId') !== spaceId || schema.metadata.get('schemaVersion') !== VECTOR_SCHEMA_VERSION
      || vector?.listSize !== descriptor.dimensions) throw new Error('Retrieval vector table space mismatch')
  } catch (error) {
    table?.close()
    db.close()
    throw error
  }
  const vectorTable = table
  let writes = Promise.resolve()
  function write<T>(operation: () => Promise<T>): Promise<T> {
    if (options?.readOnly) throw new Error('Retrieval vector table is read-only')
    const result = writes.then(operation)
    writes = result.then(() => undefined, () => undefined)
    return result
  }

  return {
    spaceId,
    add(chunks) {
      return write(async () => {
        const failed: Array<{ chunkId: string; reason: EmbeddingFailure | 'invalid-chunk' }> = []
        const valid = new Map<string, VectorIndexChunk>()
        for (const chunk of chunks) {
          if (validChunk(chunk)) valid.set(rowKey(chunk, chunk), chunk)
          else failed.push({ chunkId: chunk.chunkId, reason: 'invalid-chunk' })
        }
        const entries = [...valid]
        const vectors = await embedding.embedDocuments(entries.map(([, chunk]) => chunk.text))
        const rows: Array<Record<string, unknown>> = []
        entries.forEach(([key, chunk], i) => {
          const result = vectors[i]
          if ('reason' in result) {
            failed.push({ chunkId: chunk.chunkId, reason: result.reason })
            return
          }
          rows.push({
            rowKey: key, branchKey: identityKey(chunk.projectId, chunk.storyBranchId),
            sourceKey: identityKey(chunk.projectId, chunk.storyBranchId, chunk.sourceId),
            revisionKey: identityKey(chunk.revisionId),
            chunkId: chunk.chunkId, sourceId: chunk.sourceId, revisionId: chunk.revisionId,
            projectId: chunk.projectId, storyBranchId: chunk.storyBranchId,
            sourceEventSeq: chunk.sourceEventSeq, storySeq: chunk.storySeq ?? null, storyFromSeq: chunk.storyFromSeq,
            storyToSeq: chunk.storyToSeq ?? null, revealedAtSeq: chunk.revealedAtSeq ?? null,
            povId: chunk.povId ?? null, povKey: chunk.povId ? identityKey(chunk.povId) : null,
            planned: chunk.planned ?? false, vector: [...result.vector],
          })
        })
        if (rows.length > 0) {
          await vectorTable.mergeInsert('rowKey').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows)
        }
        return { indexed: rows.length, failed }
      })
    },
    async search(query, scope, options) {
      if (scope.querySpaceId !== spaceId) return { hits: [], degradedReason: 'embedding-space-unavailable' }
      if (!query.trim() || !Number.isSafeInteger(options.limit) || options.limit < 1
        || !hasIdentity(scope.projectId) || !hasIdentity(scope.storyBranchId)
        || !isEventSequence(scope.sourceWatermark) || !isEventSequence(scope.acceptedThroughSeq)
        || (options.minimumStorySeq !== undefined && !isEventSequence(options.minimumStorySeq))
        || (options.maximumStorySeq !== undefined && !isEventSequence(options.maximumStorySeq))) return { hits: [] }

      const eligible = options.eligible && new Set(options.eligible.map(row => rowKey(scope, row)))
      if (eligible?.size === 0) return { hits: [] }
      const filter = scopeFilter(scope, options, eligible)
      const capturedScope = { ...scope }
      const embedded = await embedding.embedQuery(query)
      if ('reason' in embedded) return { hits: [], degradedReason: embedded.reason }

      let rows: Array<Omit<VectorIndexChunk, 'text' | 'storyToSeq' | 'revealedAtSeq' | 'povId'> & {
        storyToSeq: number | null
        revealedAtSeq: number | null
        povId: string | null
        _distance: number
      }>
      try {
        // 默认前置过滤，先缩小授权候选，再执行精确向量 Top K。
        rows = await vectorTable.vectorSearch([...embedded.vector]).column('vector')
          .distanceType(descriptor.distanceMetric).bypassVectorIndex()
          .where(filter).select(RESULT_COLUMNS).limit(options.diversifySources ? Math.min(options.limit * 6, 600) : options.limit)
          .toArray() as typeof rows
      } catch {
        return { hits: [], degradedReason: 'vector-index-unavailable' }
      }
      const hits: VectorHit[] = []
      const perSource = new Map<string, number>()
      for (const row of rows) {
        const { chunkId, sourceId, revisionId, _distance } = row
        if (!admitsRetrievalCandidate(capturedScope, {
          ...row, storyToSeq: row.storyToSeq ?? undefined, revealedAtSeq: row.revealedAtSeq ?? undefined,
          povId: row.povId ?? undefined, channel: 'vector', spaceId,
        }) || (eligible && !eligible.has(rowKey(capturedScope, row)))) continue
        const cosineSimilarity = unitVectorCosine({ unit: LANCE_DISTANCE_UNITS[descriptor.distanceMetric], value: _distance })
        const count = perSource.get(sourceId) ?? 0
        if (cosineSimilarity !== null && (!options.diversifySources || count < 2)) {
          perSource.set(sourceId, count + 1)
          hits.push({ chunkId, sourceId, revisionId, vectorDistance: _distance, cosineSimilarity })
          if (hits.length >= options.limit) break
        }
      }
      return { hits }
    },
    removeSource(source, preserveRevisionId) {
      return write(async () => {
        const sourceKey = identityKey(source.projectId, source.storyBranchId, source.sourceId)
        const preserve = preserveRevisionId !== undefined ? ` AND revisionKey != '${identityKey(preserveRevisionId)}'` : ''
        await vectorTable.delete(`sourceKey = '${sourceKey}'${preserve}`)
      })
    },
    async compact() {
      if (options?.readOnly) throw new Error('Retrieval vector table is read-only')
      // 仅压实未发布代际。减少小批写入的碎片，查询仍走同空间精确搜索。
      await vectorTable.optimize({ cleanupOlderThan: new Date() })
    },
    close() {
      vectorTable.close()
      db.close()
    },
  }
}
