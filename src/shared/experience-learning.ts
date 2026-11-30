export type ExperienceScope = 'project' | 'profile'
export type ExperienceKind = 'preference' | 'feedback' | 'edit-proposal'
export type ExperienceStatus = 'candidate' | 'active' | 'disputed' | 'stale' | 'archived' | 'revoked'
export type ExperienceConfidence = 'observed' | 'repeated' | 'explicit' | 'confirmed'
export type ExperienceOutcome = 'requested' | 'accepted' | 'rejected'
export type ExperienceTaskKind = 'writing' | 'revision' | 'conversation'

/** 回溯键指向已落盘用户消息、反馈或作者处置回执。经验不会复制正文或工具结果。 */
export interface ExperienceEvidence {
  sourceId: string
  taskId: string
  messageId: string
  atMs: number
}

export interface ExperienceEntry {
  id: string
  kind: ExperienceKind
  scope: ExperienceScope
  situation: ExperienceTaskKind
  action: string
  outcome: ExperienceOutcome
  status: ExperienceStatus
  confidenceClass: ExperienceConfidence
  evidenceRefs: ExperienceEvidence[]
  counterEvidenceRefs: ExperienceEvidence[]
  applicableTaskKinds: ExperienceTaskKind[]
  expiresAt?: number
  canExtract?: boolean
  suggestion?: string
}

export interface ExperienceLearningView {
  entries: ExperienceEntry[]
  completedTurns: number
  failedTurns: number
  pending: number
}

/** 模型上下文只收到允许的写作习惯与本次证据修订摘要。 */
export interface ActiveExperienceView {
  preferences: string[]
  revision: string
}
