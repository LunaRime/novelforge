import type { StorySourceRevision, StorySourceSnapshot } from './source-identity'

export interface StoryMemorySourceChange extends StorySourceRevision {
  eventId: string
  kind: 'accepted' | 'withdrawn'
  storySeq: number
  committedAtMs: number
  volumeId?: string
}

export type StoryMemoryKind = 'event' | 'state' | 'relationship' | 'item_ownership' | 'rule' | 'foreshadow' | 'knowledge' | 'summary' | 'experience'
export type StoryMemoryStatus = 'candidate' | 'active' | 'stale' | 'disputed' | 'superseded' | 'rejected'
export type StoryMemoryAuthority = 'machine' | 'confirmed' | 'manual'

/** 偏移使用 UTF-16 code unit，与编辑器定位和 JS 字符串切片一致。 */
export interface StoryMemoryEvidence {
  quote: string
  startOffset: number
  endOffset: number
}

export interface StoryMemoryFact {
  kind: StoryMemoryKind
  key: string
  value: string
  entityId?: string
  evidence: StoryMemoryEvidence
  storyFromSeq: number
  /** 有效区间为左闭右开。空值代表暂未结束。 */
  storyToSeq?: number
  revealedAtSeq?: number
  povEntityId?: string
  dependencies?: string[]
}

export interface StoryMemoryFactView extends StoryMemoryFact {
  memoryId: string
  versionId: string
  status: StoryMemoryStatus
  authority: StoryMemoryAuthority
  source: StorySourceRevision
}

export interface StoryMemoryQuery extends StorySourceSnapshot {
  acceptedThroughSeq: number
  povEntityId?: string
  entityId?: string
  characterFactsOnly?: boolean
  limit: number
}
