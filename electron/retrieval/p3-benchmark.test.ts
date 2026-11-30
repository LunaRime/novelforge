import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { admitsRetrievalCandidate, type RetrievalScope } from '../../src/core'
import { computeTextStats } from '../../src/services/text-stats'
import {
  CAPACITY_PROFILES, CORPUS_VERSION, STORY_SCOPE, generateCapacityChapters, makeRetrievalCorpus, type LabeledQuery,
} from '../../tests/fixtures/ai-longform/corpus'
import { addChunks, closeConnection, searchWithScope } from '../vector-store'
import { chunkRetrievalDocument, retrievalContentHash, RETRIEVAL_CHUNKER_VERSION, type IndexedRetrievalChunk, type RetrievalDocument } from './chunks'
import { admitAnswerCandidates, answerCosineFloor, assembleRetrievalEvidence, missingEvidenceRequirements, rankRetrievalEvidence,
  type EvidenceRequirements, type ScoredCandidate } from './evidence-packet'
import { LexicalIndex, LEXICAL_TOKENIZER_VERSION, type RetrievalEntityAliases } from './lexical-index'
import { createRetrievalEmbedding, type RetrievalEmbedding } from './vector-embedding'
import { openVectorIndex, type VectorIndex } from './vector-index'
import { createProviderRetrievalEmbedding } from './vector-provider'

vi.mock('../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const GENERATION = 'p3-benchmark'
const TOP_K = 20
const PACKET_BUDGET = 24_000
const COLD_TRIALS = 12
const LOCAL_CHAPTERS = 10
const SOURCE_BATCH = 64
const VECTOR_COSINE_FLOOR = 0.25
type Profile = keyof typeof CAPACITY_PROFILES
type Corpus = ReturnType<typeof makeRetrievalCorpus>
type Mode = 'old-lexical-local' | 'old-hybrid-local' | 'old-hybrid-global' | 'p3-lexical' | 'p3-hybrid'
type RetrievalRow = { id: string; channels: string[]; outsideScope: boolean }
type LaneTiming = { lexicalMs: number; entityMs: number; vectorMs: number; hydrateMs: number }
type QueryResult = {
  rows: RetrievalRow[]
  rawLeaks: number
  verifiedChunks?: number
  qualified?: { hits: number; missing: string[] }
  elapsedMs: number
  local?: LaneTiming
  global?: LaneTiming
}
type JudgedResult = QueryResult & { query: LabeledQuery }

function bytes(directory: string) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0)
}

function p95(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0
}

function summarize(results: JudgedResult[]) {
  const statistics = (rows: JudgedResult[]) => {
    const answered = rows.filter(row => row.query.expectedIds.length > 0)
    const noAnswer = rows.filter(row => row.query.expectedIds.length === 0)
    let recall = 0
    let dcg = 0
    let missingLabeled = 0
    for (const { query, rows: hits } of answered) {
      const relevant = new Set(query.expectedIds)
      const unique = new Set(hits.slice(0, TOP_K).filter(hit => relevant.has(hit.id)).map(hit => hit.id))
      if (unique.size === 0) missingLabeled++
      recall += unique.size / relevant.size
      const credited = new Set<string>()
      const normalizedGain = (count: number, precision: (offset: number) => number) =>
        Array.from({ length: count }, (_, offset) => precision(offset) / Math.log2(offset + 2)).reduce((a, b) => a + b, 0)
      const ideal = normalizedGain(Math.min(10, relevant.size), () => 1)
      dcg += normalizedGain(Math.min(10, hits.length), offset => {
        const id = hits[offset].id
        if (!relevant.has(id) || credited.has(id)) return 0
        credited.add(id)
        return 1
      }) / ideal
    }
    return {
      count: rows.length,
      recallAt20: answered.length ? recall / answered.length : null,
      ndcgAt10: answered.length ? dcg / answered.length : null,
      missingLabeled, noAnswerWithheld: noAnswer.filter(row => row.rows.length === 0).length,
      noAnswerInjected: noAnswer.filter(row => row.rows.length > 0).length,
      ...(rows.some(row => row.qualified) && {
        qualified: {
          answerQueriesWithMissingRequiredSource: answered.filter(row => row.qualified?.missing.length).length,
          noAnswerQueriesWithEmptyPacket: noAnswer.filter(row => row.qualified?.hits === 0).length,
          noAnswerQueriesWithAllRequiredSourcesMissing: noAnswer.filter(row => row.qualified
            && row.qualified.missing.length === row.query.forbiddenIds.length).length,
        },
      }),
      noAnswerByChannel: Object.fromEntries(['lexical', 'entity', 'vector', 'fts'].map(channel =>
        [channel, noAnswer.filter(row => row.rows.some(hit => hit.channels.includes(channel))).length])),
      queriesWithForbiddenHits: rows.filter(row => row.rows.some(hit => row.query.forbiddenIds.includes(hit.id))).length,
      queriesWithOutsideScopeHits: rows.filter(row => row.rows.some(hit => hit.outsideScope)).length,
      rawOutsideScopeHits: rows.reduce((sum, row) => sum + row.rawLeaks, 0),
      hotP95Ms: p95(rows.map(row => row.elapsedMs)),
      lanesP95Ms: Object.fromEntries((['local', 'global'] as const).map(lane => [lane,
        Object.fromEntries((['lexicalMs', 'entityMs', 'vectorMs', 'hydrateMs'] as const).map(stage =>
          [stage, p95(rows.flatMap(row => row[lane] ? [row[lane][stage]] : []))])),
      ])),
    }
  }
  return {
    total: statistics(results),
    byCategory: Object.fromEntries([...new Set(results.map(row => row.query.category))]
      .map(category => [category, statistics(results.filter(row => row.query.category === category))])),
  }
}

function document(sourceId: string, text: string, provenance: Pick<RetrievalDocument,
  'projectId' | 'storyBranchId' | 'sourceEventSeq' | 'storyFromSeq' | 'revealedAtSeq' | 'povId'>,
storySeq?: number, entityIds?: string[]): RetrievalDocument {
  const contentHash = retrievalContentHash(text)
  return {
    ...provenance, sourceId, revisionId: contentHash, contentHash,
    kind: storySeq === undefined ? 'setting' : 'chapter', authority: 'accepted',
    title: '', locator: `fixture://${sourceId}`, storySeq, entityIds, text,
  }
}

function createFixtureEmbedding(embeddingTerms: string[][]) {
  // 与 P0 的词表向量一一对应，保留没有命中词时仍非零的末维。
  const vectorize = (text: string) => [...embeddingTerms.map(terms => terms.some(term => text.includes(term)) ? 1 : 0), 0.1]
  const embedding = createRetrievalEmbedding({
    providerAdapter: 'p0-fixture', endpointFingerprint: CORPUS_VERSION, modelId: 'deterministic-term-vector',
    modelRevisionOrUnknown: 'v1', dimensions: embeddingTerms.length + 1, distanceMetric: 'l2',
    normalizeVersion: 'unit-v1', documentPrefix: '', queryPrefix: '', preprocessingVersion: 'identity-v1',
  }, async texts => texts.map(vectorize))
  return { vectorize, embedding }
}

function entities(corpus: Corpus): RetrievalEntityAliases[] {
  return corpus.embeddingTerms.map(([person, alias], index) => ({
    entityId: `role-${index + 1}`, aliases: [person, alias],
  }))
}

function corpusDocuments(corpus: Corpus, aliases: RetrievalEntityAliases[]) {
  return corpus.evidence.map(item => {
    const entity = aliases[Number(item.id.slice(0, 3)) - 1]
    const ids = entity.aliases.some(alias => item.text.includes(alias)) ? [entity.entityId] : []
    return document(item.id, item.text, item.provenance, item.chapter, ids)
  })
}

async function build(directory: string, scope: RetrievalScope, docs: Iterable<RetrievalDocument>,
  aliases: RetrievalEntityAliases[], embedding: RetrievalEmbedding) {
  const started = performance.now()
  const lexical = new LexicalIndex(join(directory, 'lexical.db'), GENERATION)
  let vector: VectorIndex | undefined
  let written = 0
  try {
    vector = await openVectorIndex(directory, embedding)
    lexical.replaceEntityAliases(scope, aliases)
    let batch: IndexedRetrievalChunk[] = []
    const flush = async () => {
      const result = await vector!.add(batch)
      expect(result).toEqual({ indexed: batch.length, failed: [] })
      written += result.indexed
      batch = []
    }
    for (const source of docs) {
      const chunks = chunkRetrievalDocument(source)
      lexical.replaceSource(source, chunks)
      batch.push(...chunks)
      while (batch.length >= SOURCE_BATCH) {
        const remaining = batch.slice(SOURCE_BATCH)
        batch = batch.slice(0, SOURCE_BATCH)
        await flush()
        batch = remaining
      }
    }
    if (batch.length) await flush()
    const beforeCompact = performance.now()
    await vector.compact()
    return { buildMs: performance.now() - started, compactMs: performance.now() - beforeCompact,
      ...lexical.counts(scope), indexedVectorRows: written }
  } finally {
    vector?.close()
    lexical.close()
  }
}

async function openP3(directory: string, scope: RetrievalScope, embedding: RetrievalEmbedding,
  docs: ReadonlyMap<string, RetrievalDocument>, hybrid: boolean) {
  const lexical = new LexicalIndex(join(directory, 'lexical.db'), GENERATION, { readOnly: true })
  let vector: VectorIndex | undefined
  try {
    if (hybrid) vector = await openVectorIndex(directory, embedding, { readOnly: true })
  } catch (error) {
    lexical.close()
    throw error
  }
  const outside = (id: string) => {
    const source = docs.get(id)
    return !source || !admitsRetrievalCandidate(scope, { ...source, channel: 'lexical' })
      || (source.storySeq !== undefined && source.storySeq > scope.acceptedThroughSeq)
  }
  return {
    close() { vector?.close(); lexical.close() },
    async query(text: string, packet: boolean, requirements?: EvidenceRequirements): Promise<QueryResult> {
      const started = performance.now()
      let rawLeaks = 0
      const collect = async (minimumStorySeq?: number) => {
        let began = performance.now()
        const fts = lexical.searchLexical(text, scope, { limit: 40, minimumStorySeq })
        const lexicalMs = performance.now() - began
        began = performance.now()
        const exact = lexical.searchEntities(text, [], scope, { limit: 20, minimumStorySeq })
        const entityMs = performance.now() - began
        rawLeaks += [...fts, ...exact].filter(hit => outside(hit.sourceId)).length
        const semantic: ScoredCandidate[] = []
        let vectorMs = 0
        let hydrateMs = 0
        if (vector) {
          began = performance.now()
          const result = await vector.search(text, scope, { limit: 40, minimumStorySeq, diversifySources: true })
          vectorMs = performance.now() - began
          began = performance.now()
          expect(result.degradedReason).toBeUndefined()
          rawLeaks += result.hits.filter(hit => outside(hit.sourceId)).length
          for (const hit of result.hits) {
            if (hit.cosineSimilarity < VECTOR_COSINE_FLOOR) continue
            const chunk = lexical.getChunk(hit.chunkId, scope)
            if (chunk && chunk.sourceId === hit.sourceId && chunk.revisionId === hit.revisionId) {
              semantic.push({ ...chunk, channel: 'vector', generationId: GENERATION, spaceId: vector.spaceId,
                vectorDistance: hit.vectorDistance, cosineSimilarity: hit.cosineSimilarity })
            }
          }
          hydrateMs = performance.now() - began
        }
        return { candidates: [fts, exact, semantic], timing: { lexicalMs, entityMs, vectorMs, hydrateMs } }
      }
      const [local, global] = await Promise.all([
        collect(Math.max(0, scope.acceptedThroughSeq - LOCAL_CHAPTERS + 1)), collect(),
      ])
      const ranked = rankRetrievalEvidence(scope, GENERATION, 'both', 50, local.candidates, global.candidates)
      const sourceAccess = {
        load: async (hit: { sourceId: string }) => docs.get(hit.sourceId)?.text ?? null,
        locate: (hit: { chunkId: string }) => lexical.getChunk(hit.chunkId, scope),
        neighbors: (hit: { chunkId: string }) => lexical.getAdjacent(hit.chunkId, scope),
      }
      const admissible = embedding.descriptor.providerAdapter === 'ollama-embed-v1'
        ? admitAnswerCandidates(text, ranked, lexical.hasExactEntityAlias(text, scope), answerCosineFloor(hybrid ? embedding.descriptor : undefined)) : ranked
      const final = !packet ? ranked.slice(0, TOP_K) : (await assembleRetrievalEvidence(admissible, sourceAccess, TOP_K, PACKET_BUDGET)).hits
      const elapsedMs = performance.now() - started
      const qualified = requirements && (await assembleRetrievalEvidence(ranked, sourceAccess, TOP_K, PACKET_BUDGET, undefined, requirements)).hits
      return {
        elapsedMs, rawLeaks, local: local.timing, global: global.timing,
        qualified: qualified && requirements ? { hits: qualified.length, missing: missingEvidenceRequirements(qualified, requirements) } : undefined,
        verifiedChunks: packet ? final.length : undefined,
        rows: final.map(hit => ({ id: hit.sourceId, channels: hit.channels, outsideScope: outside(hit.sourceId) })),
      }
    },
  }
}

async function measureBaseline(directory: string, corpus: Corpus, vectorize: (text: string) => number[]) {
  const evidenceByText = new Map(corpus.evidence.map(item => [item.text, item]))
  const groups = new Map<number | undefined, Corpus['evidence']>()
  for (const item of corpus.evidence) {
    const group = groups.get(item.chapter) ?? []
    group.push(item)
    groups.set(item.chapter, group)
  }
  const started = performance.now()
  for (const [chapter, group] of groups) {
    const texts = group.map(item => item.text)
    const added = await addChunks(directory, `fixture-${chapter}`, `synthetic-${chapter ?? 'unplaced'}.txt`,
      texts, texts.map(vectorize), undefined, { chapterNumber: chapter })
    expect(added).toMatchObject({ success: true, chunkCount: texts.length })
  }
  const buildMs = performance.now() - started
  const indexBytes = bytes(directory)
  const metrics = {} as Record<Mode, ReturnType<typeof summarize> & { coldP95Ms: number }>
  const raw = {} as Record<Mode, JudgedResult[]>
  for (const mode of ['old-lexical-local', 'old-hybrid-local', 'old-hybrid-global'] as const) {
    const query = async (text: string): Promise<QueryResult> => {
      const vector = mode === 'old-lexical-local' ? undefined : vectorize(text)
      const scope: [number, number] | undefined = mode === 'old-hybrid-global' ? undefined : [40, 60]
      const began = performance.now()
      const hits = await searchWithScope(directory, text, vector, TOP_K, scope)
      const elapsedMs = performance.now() - began
      const rows = hits.map(hit => {
        const item = evidenceByText.get(hit.text)!
        return { id: item.id, channels: hit.source ? [hit.source] : [], outsideScope: !admitsRetrievalCandidate(STORY_SCOPE, item.provenance) }
      })
      return { rows, elapsedMs, rawLeaks: rows.filter(row => row.outsideScope).length }
    }
    const cold = []
    for (const item of corpus.questions.slice(0, COLD_TRIALS)) {
      await closeConnection(directory)
      cold.push((await query(item.text)).elapsedMs)
    }
    const results = []
    for (const item of corpus.questions) results.push({ ...await query(item.text), query: item })
    metrics[mode] = { ...summarize(results), coldP95Ms: p95(cold) }
    raw[mode] = results
  }
  return { buildMs, indexBytes, metrics, raw }
}

async function measureP3(directory: string, scope: RetrievalScope, docs: ReadonlyMap<string, RetrievalDocument>,
  questions: LabeledQuery[], embedding: RetrievalEmbedding, packet: boolean) {
  const metrics = {} as Record<Mode, ReturnType<typeof summarize> & { coldP95Ms: number }>
  const raw = {} as Record<Mode, JudgedResult[]>
  for (const mode of ['p3-lexical', 'p3-hybrid'] as const) {
    const hybrid = mode === 'p3-hybrid'
    const cold = []
    for (const item of questions.slice(0, COLD_TRIALS)) {
      const began = performance.now()
      const reader = await openP3(directory, scope, embedding, docs, hybrid)
      try {
        await reader.query(item.text, packet)
        cold.push(performance.now() - began)
      } finally { reader.close() }
    }
    const reader = await openP3(directory, scope, embedding, docs, hybrid)
    try {
      await reader.query(questions[0].text, packet)
      const results = []
      for (const item of questions) {
        // 使用题目已有的来源标注复验显式要求，另保留不提供来源要求的开放查询。
        const requirements = packet ? { sourceIds: item.expectedIds.length ? item.expectedIds : item.forbiddenIds, literals: [] } : undefined
        results.push({ ...await reader.query(item.text, packet, requirements), query: item })
      }
      metrics[mode] = { ...summarize(results), coldP95Ms: p95(cold) }
      raw[mode] = results
    } finally { reader.close() }
  }
  return { metrics, raw }
}

async function measureCapacity(directory: string, profile: Profile, corpus: Corpus, embedding: RetrievalEmbedding) {
  const count = CAPACITY_PROFILES[profile].chapters
  const scope = { ...STORY_SCOPE, projectId: `capacity-${profile}`, sourceWatermark: count,
    acceptedThroughSeq: Math.floor(count / 2), querySpaceId: embedding.spaceId }
  const aliases = entities(corpus)
  const inputHash = createHash('sha256')
  let wordCount = 0
  let sourceBytes = 0
  const docs = new Map<string, RetrievalDocument>()
  function* sources() {
    for (const { chapter, text } of generateCapacityChapters(profile)) {
      wordCount += computeTextStats(text).novelWordCount
      sourceBytes += Buffer.byteLength(text)
      inputHash.update(JSON.stringify([chapter, text]) + '\n')
      const entity = aliases[(chapter - 1) % aliases.length]
      const item = document(`capacity-${chapter}`, text,
        { ...scope, sourceEventSeq: chapter, storyFromSeq: chapter }, chapter, [entity.entityId])
      docs.set(item.sourceId, item)
      yield item
    }
  }

  const index = await build(directory, scope, sources(), aliases, embedding)
  const indexBytes = bytes(directory)
  expect(index.sources).toBe(count)
  expect(index.chunks).toBe(index.indexedVectorRows)
  expect(wordCount).toBe(count * CAPACITY_PROFILES[profile].charactersPerChapter)
  const queries = corpus.questions.filter(item => item.category === 'entity' || item.category === 'foreshadow')
    .filter((_, index) => index % 5 === 0).map((item, index): LabeledQuery => {
      const chapter = Number(item.id.split('-').at(-1))
      // 容量样本循环使用 100 组身份，截止章之前的多个位置都是有效答案。
      const expectedIds = Array.from({ length: Math.ceil(scope.acceptedThroughSeq / 100) }, (_, cycle) => cycle * 100 + chapter)
        .filter(value => value <= scope.acceptedThroughSeq).map(value => `capacity-${value}`)
      return { ...item, id: `capacity-${index + 1}`, expectedIds, forbiddenIds: [] }
    })
  const measurements = await measureP3(directory, scope, docs, queries, embedding, false)
  return { profile, ...index, indexBytes, sourceBytes, wordCount, sha256: inputHash.digest('hex'), measurements }
}

// 显式开启才构建临时原生索引。失败的质量门槛保留原始排名，供人工判定是否发布。
const benchmark = process.env.NOVELFORGE_P3_BENCHMARK
const realEmbedding = benchmark === 'ollama-quality'
const quality = benchmark === '1' || benchmark === 'quality' || realEmbedding
const profiles: readonly Profile[] = benchmark === '1' ? ['5m', '12m']
  : benchmark === '5m' || benchmark === '12m' ? [benchmark] : []
it.runIf(quality || profiles.length > 0)('实测 P3 双范围检索、旧入口与长篇容量', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-p3-benchmark-'))
  const baselineDirectory = join(root, 'baseline')
  const labeledDirectory = join(root, 'labeled')
  for (const directory of [baselineDirectory, labeledDirectory]) mkdirSync(directory)
  try {
    const started = performance.now()
    const corpus = makeRetrievalCorpus()
    expect(corpus.questions).toHaveLength(500)
    const { vectorize, embedding: deterministic } = createFixtureEmbedding(corpus.embeddingTerms)
    let embedding = deterministic
    if (realEmbedding) {
      const localUrl = 'http://127.0.0.1:11434'
      const models = await fetch(`${localUrl}/api/tags`, { signal: AbortSignal.timeout(4_000) }).then(response => response.json()) as {
        models?: { name: string; digest: string }[]
      }
      const model = models.models?.find(item => item.name === 'bge-m3:latest')
      if (!model) throw new Error('The ollama-quality run requires local bge-m3:latest')
      embedding = createProviderRetrievalEmbedding({ protocol: 'ollama', baseUrl: localUrl,
        modelName: model.name, modelRevision: model.digest, dimensions: 1024 })!
    }
    const scope = { ...STORY_SCOPE, querySpaceId: embedding.spaceId }
    const aliases = entities(corpus)
    const docs = corpusDocuments(corpus, aliases)
    const baseline = quality && !realEmbedding ? await measureBaseline(baselineDirectory, corpus, vectorize) : undefined
    await closeConnection(baselineDirectory)
    let labeled
    if (quality) {
      const built = await build(labeledDirectory, scope, docs, aliases, embedding)
      labeled = { ...built, indexBytes: bytes(labeledDirectory), ...await measureP3(labeledDirectory, scope,
        new Map(docs.map(source => [source.sourceId, source])), corpus.questions, embedding, true) }
    }
    const capacity = []
    for (const profile of profiles) {
      const directory = join(root, profile)
      mkdirSync(directory)
      capacity.push(await measureCapacity(directory, profile, corpus, embedding))
    }
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const report = {
      corpusVersion: CORPUS_VERSION, revision, generatedAt: new Date().toISOString(), totalMs: performance.now() - started,
      dirtyTree: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
      corpusSha256: retrievalContentHash(JSON.stringify(corpus)),
      lockfileSha256: createHash('sha256').update(readFileSync('pnpm-lock.yaml')).digest('hex'),
      benchmarkSha256: createHash('sha256').update(readFileSync('electron/retrieval/p3-benchmark.test.ts')).digest('hex'),
      versions: { lance: '0.27.2', tokenizer: LEXICAL_TOKENIZER_VERSION, chunker: RETRIEVAL_CHUNKER_VERSION,
        embeddingSpaceId: embedding.spaceId, dimensions: embedding.descriptor.dimensions,
        model: embedding.descriptor.modelId, modelRevision: embedding.descriptor.modelRevisionOrUnknown },
      environment: { platform: process.platform, arch: process.arch, os: release(), node: process.version,
        sqlite: process.versions.sqlite, cpu: cpus()[0]?.model, threads: cpus().length, memoryBytes: totalmem() },
      method: {
        topK: TOP_K, coldTrials: COLD_TRIALS, coldMethod: 'open/reopen and first query, OS cache retained',
        localWindow: [41, 50], baselineLocalWindow: [40, 60], packetBudget: PACKET_BUDGET, vectorCosineFloor: VECTOR_COSINE_FLOOR,
        capacityMode: 'ranked candidates, accepted through half of chapters', syntheticEmbedding: !realEmbedding,
        answerAdmission: realEmbedding ? 'lookup, BGE-M3 plus exact literal and entity evidence' : 'candidate comparison, no answer admission',
      },
      baseline, labeled, capacity,
    }
    const directory = join('logs', 'tmp')
    mkdirSync(directory, { recursive: true })
    const file = join(directory, `longform-p3-${revision.slice(0, 7)}-${Date.now()}.json`)
    writeFileSync(file, JSON.stringify(report), { flag: 'wx' })
    console.info(file)
  } finally {
    await closeConnection(baselineDirectory)
    rmSync(root, { recursive: true, force: true })
  }
}, 900_000)
