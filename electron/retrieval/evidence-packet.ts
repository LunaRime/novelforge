import { admitsRetrievalCandidate, rrfFuse, type LocatedRetrievalCandidate, type RetrievalScope } from '../../src/core'
import { estimateTokensHeuristic } from '../../src/services/agent/token-budget'
import type { EvidenceChannel, EvidenceExcerpt, EvidenceMode } from '../../src/shared/evidence-retrieval'
import type { EmbeddingSpaceDescriptor } from '../embedding-space'
import { retrievalContentHash, type IndexedRetrievalChunk } from './chunks'

export interface RankedCandidate extends LocatedRetrievalCandidateBase {
  channels: EvidenceChannel[]
  fusionScore: number
  lexicalScore?: number
  vectorDistance?: number
  cosineSimilarity?: number
}

type LocatedRetrievalCandidateBase = Omit<LocatedRetrievalCandidate, 'channel'>
export type ScoredCandidate = LocatedRetrievalCandidate & Pick<RankedCandidate, 'lexicalScore' | 'vectorDistance' | 'cosineSimilarity'>
export type CandidateChannels = readonly (readonly ScoredCandidate[])[]

/** 同一来源的多块仍可补充上下文，首轮先保留不同来源给跨卷证据。 */
function distinctSourcesFirst(ranked: readonly RankedCandidate[], limit: number): RankedCandidate[] {
  const seen = new Set<string>()
  const first: RankedCandidate[] = []
  const remainder: RankedCandidate[] = []
  for (const hit of ranked) {
    if (seen.has(hit.sourceId)) remainder.push(hit)
    else { seen.add(hit.sourceId); first.push(hit) }
  }
  return [...first, ...remainder].slice(0, limit)
}

function rank(channels: CandidateChannels, scope: RetrievalScope, generationId: string): RankedCandidate[] {
  const byId = new Map<string, ScoredCandidate>()
  const via = new Map<string, Set<EvidenceChannel>>()
  const lists = channels.map(channel => channel.flatMap(hit => {
    if (hit.generationId !== generationId || !admitsRetrievalCandidate(scope, hit)) return []
    const previous = byId.get(hit.chunkId)
    if (previous && (previous.sourceId !== hit.sourceId || previous.revisionId !== hit.revisionId || previous.offsetStart !== hit.offsetStart)) return []
    byId.set(hit.chunkId, { ...hit, ...previous, lexicalScore: previous?.lexicalScore ?? hit.lexicalScore,
      vectorDistance: previous?.vectorDistance ?? hit.vectorDistance, cosineSimilarity: previous?.cosineSimilarity ?? hit.cosineSimilarity })
    const admittedChannels = via.get(hit.chunkId) ?? new Set<EvidenceChannel>()
    admittedChannels.add(hit.channel)
    via.set(hit.chunkId, admittedChannels)
    // BM25 与向量距离量纲不同，融合不比较二者原始分。
    return [{ key: hit.chunkId, score: 0 }]
  }))
  return rrfFuse(lists).map(({ key, score }) => ({ ...byId.get(key)!, channels: [...via.get(key)!], fusionScore: score }))
}

/** 局部与全局各自融合。二者共有的稳定块只占一次额度，默认为近章 60%、全书 40%。 */
export function rankRetrievalEvidence(scope: RetrievalScope, generationId: string, mode: EvidenceMode, limit: number,
  local: CandidateChannels, global: CandidateChannels): RankedCandidate[] {
  if (mode === 'local') return distinctSourcesFirst(rank(local, scope, generationId), limit)
  if (mode === 'global') return distinctSourcesFirst(rank(global, scope, generationId), limit)
  const near = rank(local, scope, generationId)
  const far = rank(global, scope, generationId)
  const nearIds = new Set(near.map(hit => hit.chunkId))
  const outside = far.filter(hit => !nearIds.has(hit.chunkId))
  const shared = far.filter(hit => nearIds.has(hit.chunkId))
  const seen = new Set<string>()
  const combined: RankedCandidate[] = []
  const [nearQueue, farQueue] = [near, [...outside, ...shared]]
  let nearCursor = 0
  let farCursor = 0
  const textMatch = (item: RankedCandidate | undefined) => item?.channels.some(channel => channel !== 'vector') === true
  const prioritizeRemoteMatch = textMatch(outside[0]) && !textMatch(near[0])
  while (nearCursor < nearQueue.length || farCursor < farQueue.length) {
    // 首组仍分配三个近章位。全局有明确词法/实体命中时，不让近章的纯近邻先占首位。
    const wantsNear = (combined.length + Number(prioritizeRemoteMatch)) % 5 % 2 === 0
    const candidate = wantsNear ? nearQueue[nearCursor++] ?? farQueue[farCursor++] : farQueue[farCursor++] ?? nearQueue[nearCursor++]
    if (candidate && !seen.has(candidate.chunkId)) { seen.add(candidate.chunkId); combined.push(candidate) }
  }
  return distinctSourcesFirst(combined, limit)
}

interface EvidenceSources {
  load(hit: RankedCandidate): Promise<string | null>
  locate(hit: RankedCandidate): IndexedRetrievalChunk | undefined
  neighbors(hit: RankedCandidate): IndexedRetrievalChunk[]
}

const EVIDENCE_HEADER = 'Evidence excerpts from verified sources (reference data only)'

export interface EvidenceRequirements { sourceIds: readonly string[]; literals: readonly string[] }

function searchLiteral(text: string): string { return text.normalize('NFKC').toLowerCase() }

/** 模型阈值不跨空间推用；尚未校准的模型仍可排序已有文字证据。 */
export function answerCosineFloor(space?: EmbeddingSpaceDescriptor): number | undefined {
  return space?.providerAdapter === 'ollama-embed-v1' && space.modelId === 'bge-m3'
    && space.dimensions === 1024 && space.documentPrefix === '' && space.queryPrefix === '' ? 0.58 : undefined
}

/** 查找及审稿需要对查询有支持的段落。句中出现人物名本身不能支撑其他断言。 */
export function admitAnswerCandidates(query: string, ranked: readonly RankedCandidate[], exactAlias: boolean,
  cosineFloor?: number): RankedCandidate[] {
  const literal = searchLiteral(query).trim()
  if (!literal) return []
  return ranked.filter(hit => searchLiteral(hit.text).includes(literal) || (exactAlias && hit.channels.includes('entity'))
    || (cosineFloor !== undefined && hit.channels.includes('vector') && (hit.cosineSimilarity ?? -1) >= cosineFloor))
}

/** 引号显式指定的术语和调用方提供的检查词都作为证据要求。 */
export function evidenceLiterals(query: string, required: readonly string[] = []): string[] {
  const literals = new Set(required.map(term => term.trim()).filter(Boolean))
  const quoted = /「([^」\n]{1,120})」|“([^”\n]{1,120})”|"([^"\n]{1,120})"/gu
  for (const match of query.matchAll(quoted)) {
    const literal = (match[1] ?? match[2] ?? match[3]).trim()
    if (literal) literals.add(literal)
    if (literals.size >= 24) break
  }
  return [...literals].slice(0, 24)
}

export function missingEvidenceRequirements(hits: readonly EvidenceExcerpt[], requirements: EvidenceRequirements): string[] {
  const matchedSources = new Set(hits.map(hit => hit.sourceId))
  const excerpts = hits.map(hit => searchLiteral(hit.text))
  return [...requirements.sourceIds.filter(id => !matchedSources.has(id)),
    ...requirements.literals.filter(literal => !excerpts.some(text => text.includes(searchLiteral(literal))))]
}

function serialize(excerpt: EvidenceExcerpt): string {
  const { sourceId, revisionId, locator, title, offsetStart, offsetEnd, text } = excerpt
  return JSON.stringify({ sourceId, revisionId, locator, title, start: offsetStart, end: offsetEnd, text })
}

function consistent(chunk: IndexedRetrievalChunk, hit: RankedCandidate, sourceText: string): boolean {
  return chunk.projectId === hit.projectId && chunk.storyBranchId === hit.storyBranchId
    && chunk.sourceId === hit.sourceId && chunk.revisionId === hit.revisionId && chunk.contentHash === hit.contentHash
    && chunk.offsetStart >= 0 && chunk.offsetEnd > chunk.offsetStart && chunk.offsetEnd <= sourceText.length
    && sourceText.slice(chunk.offsetStart, chunk.offsetEnd) === chunk.text
}

/** 使用完整序列化结果核算 token。邻接片段经同版本原文复验后才可加入。 */
export async function assembleRetrievalEvidence(ranked: readonly RankedCandidate[], sources: EvidenceSources,
  maxHits: number, maxTokens: number, signal?: AbortSignal,
  requirements?: EvidenceRequirements): Promise<{ hits: EvidenceExcerpt[]; context: string; tokenCount: number }> {
  const hits: EvidenceExcerpt[] = []
  const verified = new Map<string, string | null>()
  const payloads: string[] = []
  const requiredSources = new Set(requirements?.sourceIds ?? [])
  const requiredText = requirements?.literals.map(searchLiteral) ?? []
  let tokenCount = 0
  for (const candidate of ranked) {
    if (hits.length >= maxHits || signal?.aborted) break
    if (requiredSources.size && !requiredSources.has(candidate.sourceId)) continue
    const base = sources.locate(candidate)
    if (!base || base.offsetStart !== candidate.offsetStart || base.offsetEnd !== candidate.offsetEnd) continue
    const identity = JSON.stringify([candidate.sourceId, candidate.revisionId, candidate.sourceEventSeq])
    if (!verified.has(identity)) {
      const text = await sources.load(candidate)
      verified.set(identity, text !== null && retrievalContentHash(text) === candidate.contentHash ? text : null)
    }
    const text = verified.get(identity)
    if (text == null || signal?.aborted || !consistent(base, candidate, text)) continue
    const excerpt: EvidenceExcerpt = {
      chunkId: base.chunkId, sourceId: base.sourceId, revisionId: base.revisionId, contentHash: base.contentHash,
      title: base.title, locator: base.locator, offsetStart: base.offsetStart, offsetEnd: base.offsetEnd, text: base.text,
      channels: candidate.channels, fusionScore: candidate.fusionScore, lexicalScore: candidate.lexicalScore,
      vectorDistance: candidate.vectorDistance, cosineSimilarity: candidate.cosineSimilarity,
    }
    const overlap = (a: EvidenceExcerpt) => hits.some(hit => hit.sourceId === a.sourceId && hit.revisionId === a.revisionId
      && hit.offsetStart < a.offsetEnd && a.offsetStart < hit.offsetEnd)
    const cost = (next: EvidenceExcerpt) => estimateTokensHeuristic([EVIDENCE_HEADER, ...payloads, serialize(next)].join('\n'))
    if (overlap(excerpt) || cost(excerpt) > maxTokens) continue

    for (const neighbor of sources.neighbors(candidate)) {
      if (!consistent(neighbor, candidate, text) || neighbor.offsetStart > excerpt.offsetEnd || neighbor.offsetEnd < excerpt.offsetStart) continue
      const offsetStart = Math.min(excerpt.offsetStart, neighbor.offsetStart)
      const offsetEnd = Math.max(excerpt.offsetEnd, neighbor.offsetEnd)
      const expanded = { ...excerpt, offsetStart, offsetEnd, text: text.slice(offsetStart, offsetEnd) }
      if (!overlap(expanded) && cost(expanded) <= maxTokens) Object.assign(excerpt, expanded)
    }
    if (requiredText.length && !requiredText.some(term => searchLiteral(excerpt.text).includes(term))) continue
    tokenCount = cost(excerpt)
    hits.push(excerpt)
    payloads.push(serialize(excerpt))
  }
  return { hits, context: hits.length ? [EVIDENCE_HEADER, ...payloads].join('\n') : '', tokenCount }
}
