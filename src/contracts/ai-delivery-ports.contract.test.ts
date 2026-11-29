import { describe, expect, it, vi } from 'vitest'
import { collectRetrievalCandidates } from '../core/application/collect-retrieval-candidates'
import { enqueueMemorySourceChange } from '../core/application/enqueue-memory-source-change'
import { createCompressionExperimentBranch, submitChatCheckpoint } from '../core/application/submit-chat-checkpoint'
import type { ChatBranchSnapshot, PreparedChatCheckpoint } from '../core/ports/conversation'
import type { CommittedStorySourceChange } from '../core/ports/memory'
import type { LocatedRetrievalCandidate, RetrievalCandidateRequest } from '../core/ports/retrieval'

const source = {
  projectId: 'novel-a',
  storyBranchId: 'main',
  sourceId: 'chapter-a',
  revisionId: 'revision-a',
  contentHash: 'hash-a',
  sourceEventSeq: 9,
}

describe('剧情来源端口', () => {
  const snapshot = { projectId: source.projectId, storyBranchId: source.storyBranchId, sourceWatermark: 9 }
  const receipt: CommittedStorySourceChange = { ...source, eventId: 'source-event-a', kind: 'accepted' }

  it('记忆任务携带已提交来源及连接身份，原样传回仓储的去重回执', async () => {
    const enqueue = vi.fn()
      .mockResolvedValueOnce({ status: 'queued', jobId: 'job-1' })
      .mockResolvedValueOnce({ status: 'already-queued', jobId: 'job-1' })
    const scope = { ...snapshot, connectionToken: 'connection-a' }
    expect(await enqueueMemorySourceChange(scope, receipt, { enqueue })).toEqual({ status: 'queued', jobId: 'job-1' })
    expect(await enqueueMemorySourceChange(scope, receipt, { enqueue })).toEqual({ status: 'already-queued', jobId: 'job-1' })
    expect(enqueue.mock.calls).toEqual([[scope, receipt], [scope, receipt]])
  })

  it.each([
    { projectId: 'novel-b' },
    { storyBranchId: 'alternate' },
    { sourceEventSeq: 10 },
    { revisionId: '' },
    { eventId: '' },
  ])('拒绝不匹配的来源 %j', async changes => {
    const enqueue = vi.fn()
    expect(await enqueueMemorySourceChange({ ...snapshot, connectionToken: 'connection-a' },
      { ...receipt, ...changes }, { enqueue })).toEqual({ status: 'invalid-source' })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('检索按指定代际与来源水位取证，拒绝异分支、旧代际和无法定位的结果', async () => {
    const request: RetrievalCandidateRequest = {
      scope: { ...snapshot, acceptedThroughSeq: 40, querySpaceId: null },
      generationId: 'generation-2',
      query: '灯塔',
      maxCandidates: 1,
    }
    const valid: LocatedRetrievalCandidate = {
      ...source, generationId: request.generationId, storyFromSeq: 20, channel: 'lexical',
      chunkId: 'chunk-1', locator: 'doc://chapter/chapter-a', offsetStart: 2, offsetEnd: 4, text: '灯塔',
    }
    const readCandidates = vi.fn(async () => [
      { ...valid, generationId: 'generation-1' },
      { ...valid, storyBranchId: 'alternate' },
      { ...valid, sourceEventSeq: 10 },
      { ...valid, offsetEnd: 1 },
      { ...valid, contentHash: '' },
      valid,
      { ...valid, chunkId: 'chunk-2' },
    ])

    expect(await collectRetrievalCandidates(request, { readCandidates })).toEqual([valid])
    expect(readCandidates).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('检索等待期间外部修改水位，结果仍按首次请求的水位过滤', async () => {
    const request: RetrievalCandidateRequest = {
      scope: { ...snapshot, acceptedThroughSeq: 40, querySpaceId: null },
      generationId: 'generation-2', query: '灯塔', maxCandidates: 2,
    }
    const newer: LocatedRetrievalCandidate = {
      ...source, sourceEventSeq: 10, generationId: request.generationId, storyFromSeq: 20, channel: 'lexical',
      chunkId: 'chunk-2', locator: 'doc://chapter/chapter-a', offsetStart: 2, offsetEnd: 4, text: '灯塔',
    }
    const readCandidates = vi.fn(async () => [newer])

    const result = collectRetrievalCandidates(request, { readCandidates })
    request.scope.sourceWatermark = 10

    expect(await result).toEqual([])
    expect(readCandidates).toHaveBeenCalledWith(expect.objectContaining({
      scope: expect.objectContaining({ sourceWatermark: 9 }),
    }))
  })
})

describe('聊天分支与压缩试验端口', () => {
  const base: ChatBranchSnapshot = {
    kind: 'chat', conversationId: 'conversation-a', branchId: 'chat-a', projectId: 'novel-a',
    revision: 3, eventWatermark: 17,
  }
  const checkpoint: PreparedChatCheckpoint = {
    source: base, checkpointId: 'checkpoint-a', sourceManifestHash: 'manifest-a',
    firstEventSeq: 1, lastEventSeq: 17,
  }

  it('试验分支冻结基线的会话身份、revision 和事件上界', () => {
    const source = { ...base }
    const experiment = createCompressionExperimentBranch('trial-a', source)
    source.eventWatermark++
    expect(experiment).toEqual({ kind: 'compression-experiment', conversationId: base.conversationId,
      branchId: 'trial-a', base })
    expect(createCompressionExperimentBranch('chat-a', base)).toBeNull()
  })

  it('检查点提交由端口返回冲突或幂等回执，调用完整携带冻结版本', async () => {
    const commitCheckpoint = vi.fn()
      .mockResolvedValueOnce({ status: 'conflict' })
      .mockResolvedValueOnce({ status: 'already-committed', checkpointId: checkpoint.checkpointId })
    expect(await submitChatCheckpoint(checkpoint, { commitCheckpoint })).toEqual({ status: 'conflict' })
    expect(await submitChatCheckpoint(checkpoint, { commitCheckpoint })).toEqual({
      status: 'already-committed', checkpointId: checkpoint.checkpointId,
    })
    expect(commitCheckpoint.mock.calls).toEqual([[checkpoint], [checkpoint]])
  })

  it('试验快照不得提交为聊天检查点，越过事件上界也不触达端口', async () => {
    const experiment = createCompressionExperimentBranch('trial-a', base)!
    const commitCheckpoint = vi.fn()
    expect(await submitChatCheckpoint({ ...checkpoint, source: { ...base, ...experiment } as unknown as ChatBranchSnapshot },
      { commitCheckpoint })).toEqual({ status: 'invalid-source' })
    expect(await submitChatCheckpoint({ ...checkpoint, lastEventSeq: 18 }, { commitCheckpoint }))
      .toEqual({ status: 'invalid-source' })
    expect(commitCheckpoint).not.toHaveBeenCalled()
  })

  it('提交等待期间修改调用方副本，持久化端口仍看到原版本', async () => {
    const source = { ...base }
    const commitCheckpoint = vi.fn(async (prepared: PreparedChatCheckpoint) => {
      await Promise.resolve()
      return prepared.source.revision === 3
        ? { status: 'committed' as const, checkpointId: prepared.checkpointId }
        : { status: 'conflict' as const }
    })
    const result = submitChatCheckpoint({ ...checkpoint, source }, { commitCheckpoint })
    source.revision++

    expect(await result).toEqual({ status: 'committed', checkpointId: checkpoint.checkpointId })
  })
})
