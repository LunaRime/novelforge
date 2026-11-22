export type EmbeddingSpaceId = `embedding-v1:${string}`

export interface StoryBranchRef {
  projectId: string
  storyBranchId: string
}

export interface RetrievalScope extends StoryBranchRef {
  /** 已读取的来源提交序号上界（包含），独立于剧情时点。 */
  sourceWatermark: number
  acceptedThroughSeq: number
  povId?: string
  includePlanned?: boolean
  /** 旧库来源未知或只读词法时为 null。 */
  querySpaceId: EmbeddingSpaceId | null
}

export type RetrievalCandidate = StoryBranchRef & {
  sourceEventSeq: number
  storyFromSeq: number
  storyToSeq?: number
  revealedAtSeq?: number
  povId?: string
  planned?: boolean
} & (
  | { channel: 'lexical' | 'entity' }
  | { channel: 'vector'; spaceId: EmbeddingSpaceId | null }
)

function isSequence(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

/** 所有通道共用的证据准入。调用方应在融合排序和截断前校验。 */
export function admitsRetrievalCandidate(scope: RetrievalScope, candidate: RetrievalCandidate): boolean {
  if (!scope.projectId.trim() || !scope.storyBranchId.trim() ||
      candidate.projectId !== scope.projectId || candidate.storyBranchId !== scope.storyBranchId) return false

  const through = scope.acceptedThroughSeq
  if (!isSequence(scope.sourceWatermark) || !isSequence(through) ||
      !isSequence(candidate.sourceEventSeq) || candidate.sourceEventSeq > scope.sourceWatermark ||
      !isSequence(candidate.storyFromSeq) || candidate.storyFromSeq > through) return false

  // 有效期为 [生效, 失效)，揭晓章本身可见。缺少视角时只采用公开证据。
  if (candidate.storyToSeq !== undefined && (!isSequence(candidate.storyToSeq) || candidate.storyToSeq <= through)) return false
  if (candidate.revealedAtSeq !== undefined && (!isSequence(candidate.revealedAtSeq) || candidate.revealedAtSeq > through)) return false
  if (candidate.povId !== undefined && (!scope.povId || candidate.povId !== scope.povId)) return false
  if (candidate.planned && scope.includePlanned !== true) return false

  if (candidate.channel === 'lexical' || candidate.channel === 'entity') return true
  return candidate.channel === 'vector' && typeof scope.querySpaceId === 'string' && scope.querySpaceId === candidate.spaceId
}
