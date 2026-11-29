import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpus, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  CAPACITY_PROFILES, CORPUS_VERSION, STORY_SCOPE, generateCapacityChapters, makeCompactionCorpus, makeRetrievalCorpus,
} from '../tests/fixtures/ai-longform/corpus'
import { admitsRetrievalCandidate } from '../src/core/retrieval/evidence-scope'
import { computeTextStats } from '../src/services/text-stats'
import { checkSummaryFidelity, collectBatchEntities, shouldWarnFidelity } from '../src/services/agent/ccr-fidelity'
import { estimateTokens, initTokenEngine } from '../src/services/agent/token-budget'
import type { AgentMessage } from '../src/shared/agent-conversation'
import { addChunks, closeConnection, getStats, searchWithScope } from './vector-store'

vi.mock('./utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

it('固定合成题数，核对答案、禁止命中和压缩保真标签', () => {
  const { evidence, questions } = makeRetrievalCorpus()
  expect(Object.fromEntries(['entity', 'alias', 'semantic', 'foreshadow', 'visibility', 'no-answer'].map(category => [
    category, questions.filter(question => question.category === category).length,
  ]))).toEqual({ entity: 100, alias: 80, semantic: 80, foreshadow: 100, visibility: 80, 'no-answer': 60 })
  expect(new Set(questions.map(question => question.id)).size).toBe(500)
  expect(new Set(evidence.map(item => item.text)).size).toBe(evidence.length)
  const byId = new Map(evidence.map(item => [item.id, item]))
  for (const question of questions) {
    for (const id of question.expectedIds) expect(admitsRetrievalCandidate(STORY_SCOPE, byId.get(id)!.provenance)).toBe(true)
    for (const id of question.forbiddenIds) expect(admitsRetrievalCandidate(STORY_SCOPE, byId.get(id)!.provenance)).toBe(false)
  }
  const compaction = makeCompactionCorpus()
  expect(new Set(compaction.map(sample => sample.id)).size).toBe(100)
  for (const sample of compaction) {
    expect(sample.history.join('\n')).toContain(sample.required)
    expect(sample.goodSummary).toContain(sample.required)
    expect(sample.goodSummary).not.toContain(sample.forbidden)
    expect(sample.badSummary).toContain(sample.forbidden)
    expect(sample.badSummary).not.toContain(sample.required)
  }
})

function measureCapacity(profile: keyof typeof CAPACITY_PROFILES) {
  const started = performance.now()
  const hash = createHash('sha256')
  let chapters = 0
  let wordCount = 0
  let bytes = 0
  for (const { chapter, text } of generateCapacityChapters(profile)) {
    const count = computeTextStats(text).novelWordCount
    expect(count).toBe(CAPACITY_PROFILES[profile].charactersPerChapter)
    wordCount += count
    chapters++
    bytes += Buffer.byteLength(text)
    hash.update(JSON.stringify([chapter, text]) + '\n')
  }
  expect(chapters).toBe(CAPACITY_PROFILES[profile].chapters)
  return { profile, chapters, wordCount, bytes, sha256: hash.digest('hex'), durationMs: performance.now() - started }
}

async function measureRetrieval(projectPath: string, corpus: ReturnType<typeof makeRetrievalCorpus>) {
  const { evidence, questions, embeddingTerms } = corpus
  const evidenceByText = new Map(evidence.map(item => [item.text, item]))
  // 用相同的词表映射文档和请求，向量只用于重复验证候选和排序，产品层不会调用该映射。
  const vectorize = (text: string) => [...embeddingTerms.map(terms => terms.some(term => text.includes(term)) ? 1 : 0), 0.1]
  const groups = new Map<number | undefined, typeof evidence>()
  for (const item of evidence) {
    const group = groups.get(item.chapter) ?? []
    group.push(item)
    groups.set(item.chapter, group)
  }
  const started = performance.now()
  for (const [chapter, group] of groups) {
    const texts = group.map(item => item.text)
    const added = await addChunks(projectPath, randomUUID(), `synthetic-${chapter ?? 'unplaced'}.txt`,
      texts, texts.map(vectorize), undefined, { chapterNumber: chapter })
    expect(added).toMatchObject({ success: true, chunkCount: group.length })
  }
  const stats = await getStats(projectPath)
  expect(stats.totalChunks).toBe(evidence.length)
  const buildMs = performance.now() - started
  const indexBytes = readdirSync(projectPath, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .reduce((bytes, entry) => bytes + statSync(path.join(entry.parentPath, entry.name)).size, 0)

  const results = []
  const modes = ['lexical-local', 'hybrid-local', 'hybrid-global'] as const
  const chapterScope: [number, number] = [40, 60]
  for (const mode of modes) {
    const scope = mode === 'hybrid-global' ? undefined : chapterScope
    for (const [index, question] of questions.entries()) {
      const vector = mode === 'lexical-local' ? undefined : vectorize(question.text)
      const queryStarted = performance.now()
      const hits = await searchWithScope(projectPath, question.text, vector, 20, scope)
      const durationMs = performance.now() - queryStarted
      const rows = hits.map(hit => {
        const item = evidenceByText.get(hit.text)!
        const outsideStoryScope = !admitsRetrievalCandidate(STORY_SCOPE, item.provenance)
        return { id: item.id, score: hit.score, channel: hit.source, outsideStoryScope }
      })
      results.push({ mode, id: question.id, category: question.category, expectedIds: question.expectedIds,
        forbiddenIds: question.forbiddenIds, firstQueryInMode: index === 0, durationMs, rows })
    }
  }
  return { buildMs, indexBytes, stats, chapterScope, results }
}

async function measureCompaction(samples: ReturnType<typeof makeCompactionCorpus>) {
  const tokenizer = await initTokenEngine()
  const rows = samples.flatMap(sample => {
    const messages: AgentMessage[] = sample.history.map((content, index) => ({
      id: `${sample.id}-${index}`, role: index === 1 ? 'assistant' : 'user', content, createdAt: index,
    }))
    const entities = collectBatchEntities(messages, { characterNames: sample.characterNames })
    const beforeTokens = estimateTokens(JSON.stringify(messages.map(({ role, content }) => ({ role, content }))))
    return ([['faithful', sample.goodSummary], ['contradictory', sample.badSummary]] as const).map(([variant, content]) => {
      const started = performance.now()
      const report = checkSummaryFidelity(entities, content)
      return {
        id: sample.id, category: sample.category, variant,
        expectedConstraintKept: content.includes(sample.required) && !content.includes(sample.forbidden),
        beforeTokens, afterTokens: estimateTokens(JSON.stringify([{ role: 'assistant', content }])),
        warn: shouldWarnFidelity(report), ...report, durationMs: performance.now() - started,
      }
    })
  })
  return { tokenizer, rows }
}

async function measureLocalPackages() {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
  const root = path.join('release', 'stable', version)
  const files = [path.join(root, `NovelForge-${version}-Installer`, `NovelForge-${version}-Installer.exe`),
    path.join(root, `NovelForge-${version}-Portable.7z`)]
  const assets = []
  for (const file of files) {
    if (!existsSync(file)) continue
    const hash = createHash('sha256')
    for await (const buffer of createReadStream(file)) hash.update(buffer)
    assets.push({ file, bytes: statSync(file).size, sha256: hash.digest('hex') })
  }
  return { version, assets }
}

// 单独运行以测量原生检索和大样本，常规 CI 只检查固定样本的完整性。
it.runIf(process.env.NOVELFORGE_LONGFORM_BASELINE === '1')('采集长篇 P0 基线逐项数据', async () => {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'nf-longform-baseline-'))
  try {
    const retrieval = makeRetrievalCorpus()
    const compaction = makeCompactionCorpus()
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const report = {
      version: CORPUS_VERSION, revision, generatedAt: new Date().toISOString(),
      trackedFilesModified: execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim() !== '',
      datasetSha256: createHash('sha256').update(JSON.stringify([retrieval, compaction])).digest('hex'),
      lockfileSha256: createHash('sha256').update(readFileSync('pnpm-lock.yaml')).digest('hex'),
      environment: { platform: process.platform, arch: process.arch, node: process.version,
        cpu: cpus()[0]?.model, threads: cpus().length, memoryBytes: totalmem() },
      retrieval: await measureRetrieval(projectPath, retrieval),
      compaction: await measureCompaction(compaction),
      capacity: [measureCapacity('5m'), measureCapacity('12m')],
      packages: await measureLocalPackages(),
    }
    const directory = path.join('logs', 'tmp')
    mkdirSync(directory, { recursive: true })
    const file = path.join(directory, `longform-p0-${revision.slice(0, 7)}-${Date.now()}.json`)
    writeFileSync(file, JSON.stringify(report), { flag: 'wx' })
    console.info(file)
  } finally {
    await closeConnection(projectPath)
    rmSync(projectPath, { recursive: true, force: true })
  }
}, 180_000)
