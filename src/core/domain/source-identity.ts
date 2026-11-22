export interface StoryBranchRef {
  projectId: string
  storyBranchId: string
}

export interface StorySourceSnapshot extends StoryBranchRef {
  /** 此项目和分支已提交的来源事件上界（包含）。 */
  sourceWatermark: number
}

export interface StorySourcePosition extends StoryBranchRef {
  sourceEventSeq: number
}

export interface StorySourceRevision extends StorySourcePosition {
  sourceId: string
  revisionId: string
  contentHash: string
}

export function hasIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isEventSequence(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export function hasSourceRevision(source: StorySourceRevision): boolean {
  return hasIdentity(source.sourceId) && hasIdentity(source.revisionId) && hasIdentity(source.contentHash)
}

/** 来源水位用于版本可见性；剧情时点和视角由各自用例另行校验。 */
export function isSourceWithinSnapshot(snapshot: StorySourceSnapshot, source: StorySourcePosition): boolean {
  return hasIdentity(snapshot.projectId) && hasIdentity(snapshot.storyBranchId)
    && source.projectId === snapshot.projectId && source.storyBranchId === snapshot.storyBranchId
    && isEventSequence(snapshot.sourceWatermark) && isEventSequence(source.sourceEventSeq)
    && source.sourceEventSeq <= snapshot.sourceWatermark
}
