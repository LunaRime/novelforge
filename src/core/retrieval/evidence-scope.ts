import { isEventSequence, isSourceWithinSnapshot, type StorySourcePosition, type StorySourceSnapshot } from '../domain/source-identity'

export type EmbeddingSpaceId = `embedding-v1:${string}`
export type { StoryBranchRef } from '../domain/source-identity'

export interface RetrievalScope extends StorySourceSnapshot {
  acceptedThroughSeq: number
  povId?: string
  includePlanned?: boolean
  /** 旧库来源未知或只读词法时为 null。 */
  querySpaceId: EmbeddingSpaceId | null
}

export type RetrievalCandidate = StorySourcePosition & {
  storyFromSeq: number
  storyToSeq?: number
  revealedAtSeq?: number
  povId?: string
  planned?: boolean
} & (
  | { channel: 'lexical' | 'entity' }
  | { channel: 'vector'; spaceId: EmbeddingSpaceId | null }
)

/** 所有通道共用的证据准入。调用方应在融合排序和截断前校验。 */
export function admitsRetrievalCandidate(scope: RetrievalScope, candidate: RetrievalCandidate): boolean {
  const through = scope.acceptedThroughSeq
  if (!isSourceWithinSnapshot(scope, candidate) || !isEventSequence(through)
      || !isEventSequence(candidate.storyFromSeq) || candidate.storyFromSeq > through) return false

  // 有效期为 [生效, 失效)，揭晓章本身可见。缺少视角时只采用公开证据。
  if (candidate.storyToSeq !== undefined && (!isEventSequence(candidate.storyToSeq) || candidate.storyToSeq <= through)) return false
  if (candidate.revealedAtSeq !== undefined && (!isEventSequence(candidate.revealedAtSeq) || candidate.revealedAtSeq > through)) return false
  if (candidate.povId !== undefined && (!scope.povId || candidate.povId !== scope.povId)) return false
  if (candidate.planned && scope.includePlanned !== true) return false

  if (candidate.channel === 'lexical' || candidate.channel === 'entity') return true
  return candidate.channel === 'vector' && typeof scope.querySpaceId === 'string' && scope.querySpaceId === candidate.spaceId
}
