import { createHash } from 'node:crypto'
import type { EmbeddingSpaceId } from '../../src/core'
import { identifyEmbeddingSpace, type EmbeddingSpaceDescriptor } from '../embedding-space'

export type RetrievalEmbeddingRole = 'document' | 'query'
export type EmbeddingFailure = 'embedding-unavailable' | 'embedding-batch-mismatch' | 'invalid-vector'
export type EmbeddedVector = { vector: readonly number[] } | { reason: EmbeddingFailure }
export type RetrievalEmbeddingProvider = (inputs: string[], role: RetrievalEmbeddingRole) => Promise<readonly unknown[]>

export interface RetrievalEmbedding {
  readonly spaceId: EmbeddingSpaceId
  readonly descriptor: Readonly<EmbeddingSpaceDescriptor>
  embedDocuments(texts: readonly string[]): Promise<EmbeddedVector[]>
  embedQuery(text: string): Promise<EmbeddedVector>
}

const CACHE_LIMIT = 500
const CACHE_TTL_MS = 30 * 60 * 1000
const BATCH_LIMIT = 50

/** 先缩放再求范数，保留极端有限值，拒绝空位、非数和零向量。 */
function normalizeUnitVector(raw: unknown, dimensions: number): readonly number[] | null {
  if (!Array.isArray(raw) || raw.length !== dimensions) return null
  let scale = 0
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    scale = Math.max(scale, Math.abs(value))
  }
  if (scale === 0) return null
  const scaled = raw.map(value => value / scale)
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0))
  return Object.freeze(scaled.map(value => value / norm))
}

/** 适配器固定绑定一个真实 embedding 来源。服务中断时，上游仍可使用词法证据。 */
export function createRetrievalEmbedding(
  descriptor: EmbeddingSpaceDescriptor,
  provider: RetrievalEmbeddingProvider,
): RetrievalEmbedding {
  const space = Object.freeze({ ...descriptor })
  const spaceId = identifyEmbeddingSpace(space)
  if (!spaceId) throw new Error('Invalid retrieval embedding space')

  const cache = new Map<string, { vector: readonly number[]; expires: number }>()
  const pendingQueries = new Map<string, Promise<EmbeddedVector>>()

  function prepare(text: string, role: RetrievalEmbeddingRole) {
    const prefix = role === 'query' ? space.queryPrefix : space.documentPrefix
    const input = prefix + text
    const inputHash = createHash('sha256').update(input, 'utf16le').digest('hex')
    // 同一文本在文档和查询角色可调用不同任务类型，前缀相同也各自缓存。
    const key = JSON.stringify([spaceId, space.preprocessingVersion, role, inputHash])
    return { input, key }
  }

  function fromCache(key: string): readonly number[] | undefined {
    const entry = cache.get(key)
    if (!entry) return undefined
    cache.delete(key)
    if (entry.expires <= Date.now()) return undefined
    cache.set(key, entry)
    return entry.vector
  }

  function remember(key: string, vector: readonly number[]): void {
    cache.set(key, { vector, expires: Date.now() + CACHE_TTL_MS })
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }

  async function request(inputs: string[], role: RetrievalEmbeddingRole): Promise<EmbeddedVector[]> {
    const fail = (reason: EmbeddingFailure) => inputs.map(() => ({ reason }))
    let raw: readonly unknown[]
    try {
      raw = await provider(inputs, role)
    } catch {
      return fail('embedding-unavailable')
    }
    // 无明确位置的服务如果缺行或多行，无法证明哪些输入与响应仍然对应。
    if (!Array.isArray(raw) || raw.length !== inputs.length) return fail('embedding-batch-mismatch')
    return inputs.map((_, index) => {
      const vector = normalizeUnitVector(raw[index], space.dimensions)
      return vector ? { vector } : { reason: 'invalid-vector' }
    })
  }

  return {
    spaceId,
    descriptor: space,
    async embedDocuments(texts) {
      const results: EmbeddedVector[] = Array.from({ length: texts.length }, () => ({ reason: 'invalid-vector' }))
      for (let start = 0; start < texts.length; start += BATCH_LIMIT) {
        const missed: Array<{ index: number; input: string; key: string }> = []
        texts.slice(start, start + BATCH_LIMIT).forEach((text, offset) => {
          if (!text.trim()) return
          const index = start + offset
          const entry = prepare(text, 'document')
          const vector = fromCache(entry.key)
          if (vector) results[index] = { vector }
          else missed.push({ index, ...entry })
        })
        if (missed.length === 0) continue
        const batch = await request(missed.map(entry => entry.input), 'document')
        missed.forEach(({ index, key }, position) => {
          const result = batch[position]
          results[index] = result
          if ('vector' in result) remember(key, result.vector)
        })
      }
      return results
    },
    async embedQuery(text) {
      if (!text.trim()) return { reason: 'invalid-vector' }
      const { input, key } = prepare(text, 'query')
      const vector = fromCache(key)
      if (vector) return { vector }
      const pending = pendingQueries.get(key)
      if (pending) return pending
      const query = request([input], 'query').then(([result]) => {
        if ('vector' in result) remember(key, result.vector)
        return result
      }).finally(() => pendingQueries.delete(key))
      pendingQueries.set(key, query)
      return query
    },
  }
}
