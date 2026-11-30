import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isEventSequence, type RetrievalScope } from '../../src/core'
import type { EvidenceDegradation, EvidenceRequest, EvidenceResult } from '../../src/shared/evidence-retrieval'
import type { MemorySourceChange } from '../services/memory-source-journal'
import type { MemorySourceReader } from '../services/memory-source-reader'
import { getProjectDataDir } from '../utils/config-utils'
import { chunkRetrievalDocument, RETRIEVAL_CHUNKER_VERSION, type IndexedRetrievalChunk } from './chunks'
import { admitAnswerCandidates, answerCosineFloor, assembleRetrievalEvidence, evidenceLiterals, missingEvidenceRequirements,
  rankRetrievalEvidence, type ScoredCandidate } from './evidence-packet'
import { RetrievalGenerationStore, type RetrievalGenerationContext, type RetrievalGenerationManifest } from './generations'
import { LexicalIndex, LEXICAL_TOKENIZER_VERSION } from './lexical-index'
import type { RetrievalEmbedding } from './vector-embedding'
import { openVectorIndex } from './vector-index'
import { startRetrievalTracking } from './project'

const PAGE_SIZE = 64
const QUERY_DEADLINE_MS = 8_000
const VECTOR_DEADLINE_MS = 5_000

function storeFor(reader: MemorySourceReader): RetrievalGenerationStore {
  return new RetrievalGenerationStore(getProjectDataDir(reader.projectPath))
}

/** 首次建立索引时分批登记旧正式稿。两批之间让出主线程，作者可继续写稿。 */
async function reconcileAll(reader: MemorySourceReader, signal?: AbortSignal): Promise<void> {
  let after = 0
  for (;;) {
    signal?.throwIfAborted()
    const page = await reader.reconcile(after, PAGE_SIZE)
    if (page.next === null) return
    if (page.next <= after) throw new Error('Invalid source reconciliation cursor')
    after = page.next
    await setImmediate()
  }
}

export function evidenceGeneration(reader: MemorySourceReader): Promise<RetrievalGenerationManifest | null> {
  return storeFor(reader).withActive(({ manifest }) => manifest)
}

/** 只从提交日志重建。任何写入或验证失败都由代际存储保留旧索引。 */
export async function rebuildStoryEvidence(reader: MemorySourceReader, embedding: RetrievalEmbedding | null,
  signal?: AbortSignal): Promise<RetrievalGenerationManifest> {
  reader.scope()
  startRetrievalTracking(reader.projectPath)
  await reconcileAll(reader, signal)
  const branch = reader.scope()
  const identities = reader.characterIdentities?.() ?? []
  const entities = identities.map(({ uid, name, aliases }) => ({ entityId: uid, aliases: [...new Set([name, ...aliases])] }))
  const owner = new Map<string, string | null>()
  for (const { entityId, aliases } of entities) for (const alias of aliases) {
    if (alias.trim()) owner.set(alias, owner.has(alias) && owner.get(alias) !== entityId ? null : entityId)
  }
  const matchEntityIds = (text: string) => [...new Set([...owner].flatMap(([alias, entityId]) => entityId && text.includes(alias) ? [entityId] : []))]
  const fingerprints = new Map<string, string>()

  async function apply(context: RetrievalGenerationContext, changes: readonly MemorySourceChange[]) {
    const lexical = new LexicalIndex(join(context.directory, 'lexical.db'), context.generationId)
    let vector: Awaited<ReturnType<typeof openVectorIndex>> | undefined
    try {
      lexical.replaceEntityAliases(branch, entities)
      if (embedding) vector = await openVectorIndex(context.directory, embedding)
      let pending: IndexedRetrievalChunk[] = []
      const flush = async () => {
        if (!vector || pending.length === 0) return
        const result = await vector.add(pending.splice(0, PAGE_SIZE))
        if (result.failed.length) throw new Error('Embedding batch could not be fully indexed')
      }
      for (const change of changes) {
        context.signal?.throwIfAborted()
        reader.scope()
        const body = change.kind === 'accepted' ? await reader.readCurrent(change) : null
        if (vector && fingerprints.has(change.sourceId)) {
          pending = pending.filter(chunk => chunk.sourceId !== change.sourceId)
          await vector.removeSource(change)
        }
        if (body === null || !body.trim()) {
          lexical.withdrawSource(change)
          fingerprints.delete(change.sourceId)
          continue
        }
        const chunks = chunkRetrievalDocument({ ...change, kind: 'chapter', authority: 'accepted', locator: `chapter:${change.storySeq}`,
          title: `#${change.storySeq}`, storyFromSeq: change.storySeq, text: body })
          .map(chunk => ({ ...chunk, entityIds: matchEntityIds(chunk.text) }))
        if (chunks.length === 0) throw new Error('Accepted manuscript could not be verified for indexing')
        lexical.replaceSource(change, chunks)
        fingerprints.set(change.sourceId, JSON.stringify([change.revisionId, change.contentHash, chunks.length]))
        if (vector) {
          pending.push(...chunks)
          while (pending.length >= PAGE_SIZE) await flush()
        }
      }
      await flush()
    } finally { lexical.close(); vector?.close() }
  }

  return storeFor(reader).rebuild<MemorySourceChange>({
    signal,
    sourceWatermark: () => reader.scope().sourceWatermark,
    listDeltas: (after, limit) => reader.listChanges(after, limit),
    async build(context) {
      let after = 0
      // 空项目也创建可读的词法库，manifest 会记录实际的零覆盖。
      await apply(context, [])
      while (after < context.sourceWatermark) {
        context.signal?.throwIfAborted()
        const changes = (await reader.listChanges(after, PAGE_SIZE)).filter(change => change.sourceEventSeq <= context.sourceWatermark)
        if (changes.length === 0) throw new Error('Missing committed source events')
        await apply(context, changes)
        after = changes.at(-1)!.sourceEventSeq
        await setImmediate()
      }
    },
    applyDeltas: apply,
    async validate(context) {
      const lexical = new LexicalIndex(join(context.directory, 'lexical.db'), context.generationId, { readOnly: true })
      try {
        const counts = lexical.counts({ ...branch, sourceWatermark: context.sourceWatermark })
        if (counts.sources !== fingerprints.size) throw new Error('Retrieval source coverage changed during build')
        if (embedding && counts.chunks > PAGE_SIZE * 20) {
          const vector = await openVectorIndex(context.directory, embedding)
          try { await vector.compact() }
          finally { vector.close() }
        }
        const checksum = createHash('sha256')
        for (const [id, fingerprint] of [...fingerprints].sort(([a], [b]) => a.localeCompare(b))) checksum.update(JSON.stringify([id, fingerprint]) + '\n')
        return { sourceCount: counts.sources, chunkCount: counts.chunks, contentHash: checksum.digest('hex'),
          spaceIds: embedding ? [embedding.spaceId] : [], tokenizerVersion: LEXICAL_TOKENIZER_VERSION, chunkerVersion: RETRIEVAL_CHUNKER_VERSION }
      } finally { lexical.close() }
    },
  })
}

function bounded(value: number | undefined, fallback: number, maximum: number): number {
  return Math.min(value && Number.isSafeInteger(value) && value > 0 ? value : fallback, maximum)
}

async function raceVector<T>(work: () => Promise<T>): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([work(), new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), VECTOR_DEADLINE_MS).unref() })]) }
  finally { clearTimeout(timer) }
}

/** 确认本次请求使用的空间与代际完全一致。未知空间和超时允许继续词法检索。 */
export async function retrieveStoryEvidence(reader: MemorySourceReader, request: EvidenceRequest,
  resolveEmbedding: (spaces: readonly string[]) => RetrievalEmbedding | null, signal = AbortSignal.timeout(QUERY_DEADLINE_MS)): Promise<EvidenceResult | null> {
  const branch = reader.scope()
  const mode = request.mode ?? 'both'
  const limit = bounded(request.maxCandidates, 50, 100)
  const maxHits = bounded(request.maxHits, 5, 20)
  const entityIds = request.entityIds ?? []
  const minimumStorySeq = Math.max(0, request.acceptedThroughSeq - bounded(request.localChapters, 10, 200) + 1)
  const requirements = { sourceIds: request.requiredSourceIds ?? [], literals: evidenceLiterals(request.query, request.requiredLiterals) }
  const store = storeFor(reader)
  return store.withActive(async ({ directory, manifest }) => {
    const began = performance.now()
    const embedding = request.semantic === true && manifest.spaceIds.length ? resolveEmbedding(manifest.spaceIds) : null
    const spaceMatches = embedding !== null && manifest.spaceIds.includes(embedding.spaceId)
    const scope: RetrievalScope = { projectId: branch.projectId, storyBranchId: branch.storyBranchId,
      acceptedThroughSeq: request.acceptedThroughSeq, sourceWatermark: Math.min(manifest.sourceWatermark, branch.sourceWatermark),
      povId: request.povId, includePlanned: request.purpose === 'plan' && request.includePlanned === true,
      querySpaceId: spaceMatches ? embedding.spaceId : null }
    const lexical = new LexicalIndex(join(directory, 'lexical.db'), manifest.generationId, { readOnly: true })
    const degraded = new Set<EvidenceDegradation>()
    if (!spaceMatches) degraded.add(!manifest.spaceIds.length ? 'lexical-only' : request.semantic === true ? 'space-mismatch' : 'semantic-disabled')
    if (branch.sourceWatermark !== manifest.sourceWatermark) degraded.add('source-advanced')
    try {
      const options = { limit: Math.min(limit, 40) }
      const lex = (minStory?: number) => {
        const lanes = { ...options, minimumStorySeq: minStory }
        return [lexical.searchLexical(request.query, scope, lanes), lexical.searchEntities(request.query, entityIds, scope, { ...lanes, limit: Math.min(limit, 20) })]
      }
      const near: ScoredCandidate[][] = mode === 'global' ? [] : lex(minimumStorySeq)
      const far: ScoredCandidate[][] = mode === 'local' ? [] : lex()
      if (spaceMatches && !signal.aborted) {
        // 向量调用超时后可能仍在关闭原生连接。独立租约覆盖整个调用，避免旧代际被提前清理。
        const vectorResult = await raceVector(() => store.withActive(async current => {
          if (current.manifest.generationId !== manifest.generationId) return null
          const vector = await openVectorIndex(current.directory, embedding, { readOnly: true })
          try {
            const vectorOptions = { ...options, diversifySources: true }
            return await Promise.all([mode === 'global' ? null : vector.search(request.query, scope, { ...vectorOptions, minimumStorySeq }),
              mode === 'local' ? null : vector.search(request.query, scope, vectorOptions)])
          } finally { vector.close() }
        })).catch(() => null)
        if (!vectorResult || vectorResult === 'timeout') degraded.add(vectorResult === 'timeout' ? 'deadline' : 'embedding-unavailable')
        else {
          const [localVector, globalVector] = vectorResult
          const toCandidates = (result: NonNullable<typeof localVector>): ScoredCandidate[] => {
            if (result.degradedReason) degraded.add('embedding-unavailable')
            return result.hits.flatMap(hit => {
              // 原生近邻会返回无相关信息的底噪。无共同方向的候选不进入证据融合。
              if (hit.cosineSimilarity < 0.25) return []
              const chunk = lexical.getChunk(hit.chunkId, scope)
              return chunk && chunk.sourceId === hit.sourceId && chunk.revisionId === hit.revisionId
                ? [{ ...chunk, generationId: manifest.generationId, channel: 'vector' as const, spaceId: embedding.spaceId,
                  vectorDistance: hit.vectorDistance, cosineSimilarity: hit.cosineSimilarity }] : []
            })
          }
          if (localVector) near.push(toCandidates(localVector))
          if (globalVector) far.push(toCandidates(globalVector))
        }
      }
      const ranked = rankRetrievalEvidence(scope, manifest.generationId, mode, limit, near, far)
      const requireSupport = (request.purpose === 'lookup' || request.purpose === 'audit')
        && requirements.literals.length === 0 && requirements.sourceIds.length === 0
      const admissible = requireSupport ? admitAnswerCandidates(request.query, ranked, lexical.hasExactEntityAlias(request.query, scope),
        answerCosineFloor(spaceMatches ? embedding.descriptor : undefined)) : ranked
      const candidatesMs = performance.now() - began
      let packet = await assembleRetrievalEvidence(admissible, {
        locate: hit => lexical.getChunk(hit.chunkId, scope),
        neighbors: hit => lexical.getAdjacent(hit.chunkId, scope),
        async load(hit) {
          if (!isEventSequence(hit.sourceEventSeq) || hit.sourceEventSeq === 0) return null
          const [receipt] = await reader.listChanges(hit.sourceEventSeq - 1, 1)
          return receipt?.kind === 'accepted' && receipt.sourceEventSeq === hit.sourceEventSeq && receipt.sourceId === hit.sourceId
            && receipt.revisionId === hit.revisionId && receipt.contentHash === hit.contentHash ? reader.readCurrent(receipt) : null
        },
      }, maxHits, bounded(request.maxEvidenceTokens, 800, 24_000), signal, requirements)
      if (signal.aborted) degraded.add('deadline')
      const current = reader.scope()
      if (current.sourceWatermark !== branch.sourceWatermark) {
        degraded.add('source-advanced')
        packet = { hits: [], context: '', tokenCount: 0 }
      }
      const missing = missingEvidenceRequirements(packet.hits, requirements)
      if (requireSupport && !packet.hits.length) missing.push('query-support')
      return { ...packet, sourceWatermark: scope.sourceWatermark, generationId: manifest.generationId, degradedReasons: [...degraded],
        missingRequirements: missing, timings: { candidatesMs, verifyMs: performance.now() - began - candidatesMs } }
    } finally { lexical.close() }
  })
}
