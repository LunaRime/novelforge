import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { MemorySourceChange } from '../services/memory-source-journal'
import type { MemorySourceReader } from '../services/memory-source-reader'
import type { EvidenceRequest } from '../../src/shared/evidence-retrieval'
import { retrievalContentHash } from './chunks'
import { evidenceGeneration, rebuildStoryEvidence, retrieveStoryEvidence } from './story-retrieval'
import { createRetrievalEmbedding } from './vector-embedding'

it('重建期间原索引可读，正式稿继续提交；切换后仅返回最新已核验原文', async () => {
  const projectPath = await mkdtemp(join(tmpdir(), 'nf-story-retrieval-'))
  const changes: MemorySourceChange[] = []
  const heads = new Map<string, { change: MemorySourceChange; text: string }>()
  const record = (chapter: number, text: string) => {
    const seq = changes.length + 1
    const change: MemorySourceChange = { kind: 'accepted', projectId: 'project', storyBranchId: 'main', storySeq: chapter,
      sourceId: `chapter-${chapter}`, revisionId: `rev-${seq}`, contentHash: retrievalContentHash(text), sourceEventSeq: seq,
      eventId: `event-${seq}`, committedAtMs: 100 * seq }
    changes.push(change)
    heads.set(change.sourceId, { change, text })
    return change
  }
  let didRead: (() => void) | undefined
  let resume: (() => void) | undefined
  const staging = new Promise<void>(resolve => { didRead = resolve })
  const delay = new Promise<void>(resolve => { resume = resolve })
  let pauseRead = false
  const reader: MemorySourceReader = {
    projectPath,
    scope: () => ({ projectId: 'project', storyBranchId: 'main', sourceWatermark: changes.length, connectionToken: 'session' }),
    listChanges: async (after, limit) => changes.slice(after, after + limit),
    async readCurrent(change) {
      const current = heads.get(change.sourceId)
      if (pauseRead) { pauseRead = false; didRead?.(); await delay }
      return current?.change.revisionId === change.revisionId ? current.text : null
    },
    async commitIfCurrent(change, commit) {
      const current = heads.get(change.sourceId)
      return current?.change.revisionId === change.revisionId ? commit(current.text) : null
    },
    reconcile: async () => ({ next: null }),
    characterIdentities: () => [{ uid: 'c-lin', name: '林昭', aliases: ['掌灯人'] }],
  }
  const request = (query: string, acceptedThroughSeq: number): EvidenceRequest => ({ query, acceptedThroughSeq, purpose: 'continue', maxEvidenceTokens: 1000 })
  const chooseEmbedding = vi.fn(() => null)
  try {
    const initial = record(1, '林昭将钥匙藏在书房。')
    record(60, '林昭把手札放进钥匙柜里。')
    expect(await evidenceGeneration(reader)).toBeNull()
    const first = await rebuildStoryEvidence(reader, null)
    expect(first).toMatchObject({ sourceWatermark: 2, sourceCount: 2, spaceIds: [] })
    const old = await retrieveStoryEvidence(reader, request('掌灯人', 10), chooseEmbedding)
    expect(old?.hits).toMatchObject([{ revisionId: initial.revisionId, channels: ['entity'] }])
    expect(old?.context).not.toContain('手札')
    expect(chooseEmbedding).not.toHaveBeenCalled()

    pauseRead = true
    const rebuilding = rebuildStoryEvidence(reader, null)
    await staging
    const revised = record(1, '林昭将钥匙交给周辞。')
    expect((await evidenceGeneration(reader))?.generationId).toBe(first.generationId)
    const stale = await retrieveStoryEvidence(reader, request('钥匙', 10), chooseEmbedding)
    expect(stale?.hits).toEqual([])
    expect(stale?.degradedReasons).toContain('source-advanced')
    resume?.()
    const second = await rebuilding
    expect(second).toMatchObject({ sourceWatermark: 3, sourceCount: 2 })
    const fresh = await retrieveStoryEvidence(reader, { ...request('钥匙', 10), requiredSourceIds: [revised.sourceId, 'missing'] }, chooseEmbedding)
    expect(fresh?.hits).toMatchObject([{ revisionId: revised.revisionId, text: '林昭将钥匙交给周辞。' }])
    expect(fresh?.missingRequirements).toEqual(['missing'])
    const missing = await retrieveStoryEvidence(reader, request('林昭是否交付了「赤铜密盒」？', 10), chooseEmbedding)
    expect(missing?.hits).toEqual([])
    expect(missing?.missingRequirements).toEqual(['赤铜密盒'])
    const unsupported = await retrieveStoryEvidence(reader, { ...request('林昭公开了什么身份', 10), purpose: 'lookup' }, chooseEmbedding)
    expect(unsupported?.hits).toEqual([])
    expect(unsupported?.missingRequirements).toEqual(['query-support'])

    const generate = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]))
    const embedding = createRetrievalEmbedding({ providerAdapter: 'fixture', endpointFingerprint: 'local-only', modelId: 'fixture',
      modelRevisionOrUnknown: '1', dimensions: 2, distanceMetric: 'l2', normalizeVersion: 'test',
      documentPrefix: '', queryPrefix: '', preprocessingVersion: 'test' }, generate)
    await rebuildStoryEvidence(reader, embedding)
    const resolve = vi.fn(() => embedding)
    generate.mockClear()
    const lexicalOnly = await retrieveStoryEvidence(reader, { ...request('钥匙', 10), semantic: false }, resolve)
    expect(lexicalOnly?.degradedReasons).toContain('semantic-disabled')
    expect(lexicalOnly?.hits[0]?.revisionId).toBe(revised.revisionId)
    expect(resolve).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  } finally { resume?.(); await rm(projectPath, { recursive: true, force: true }) }
})
