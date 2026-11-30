import type { WritingDraftIdentity, WritingReview } from '../core'

export interface WritingReviewSnapshot {
  target: WritingDraftIdentity
  content: string
  evidenceHash: string
}

export interface WritingReviewState {
  snapshot: WritingReviewSnapshot
  enforced: boolean
  report?: WritingReview
  authorizationId?: string
}

export type WritingReviewAction =
  | { kind: 'read' }
  | { kind: 'report'; report: WritingReview }
  | { kind: 'manual'; revision: string; evidenceHash: string }
  | { kind: 'dispose'; reportId: string; findingId: string; reason: string }
  | { kind: 'authorize'; reportId: string; revision: string; rangeId?: string }
  | { kind: 'revoke'; authorizationId: string }

export type WritingRangeAction =
  | { kind: 'grant'; start: number; end: number }
  | { kind: 'revoke'; id: string }

export interface WritingFinalizationProof {
  reportId: string
  authorizationId: string
}
