import type { RetrievalScope } from '../core'

export type EvidenceMode = 'local' | 'global' | 'both'
export type EvidencePurpose = 'continue' | 'revise' | 'audit' | 'lookup' | 'plan'
export type EvidenceChannel = 'lexical' | 'entity' | 'vector'
export type EvidenceDegradation = 'lexical-only' | 'semantic-disabled' | 'space-mismatch' | 'embedding-unavailable' | 'source-advanced' | 'deadline'

export interface EvidenceRequest {
  query: string
  purpose: EvidencePurpose
  acceptedThroughSeq: number
  mode?: EvidenceMode
  localChapters?: number
  povId?: string
  includePlanned?: boolean
  semantic?: boolean
  entityIds?: string[]
  requiredSourceIds?: string[]
  requiredLiterals?: string[]
  maxCandidates?: number
  maxHits?: number
  maxEvidenceTokens?: number
}

export interface EvidenceExcerpt {
  chunkId: string
  sourceId: string
  revisionId: string
  contentHash: string
  locator: string
  title: string
  offsetStart: number
  offsetEnd: number
  text: string
  channels: EvidenceChannel[]
  lexicalScore?: number
  vectorDistance?: number
  cosineSimilarity?: number
  fusionScore: number
}

export interface EvidenceResult {
  hits: EvidenceExcerpt[]
  context: string
  tokenCount: number
  sourceWatermark: RetrievalScope['sourceWatermark']
  generationId: string
  degradedReasons: EvidenceDegradation[]
  missingRequirements: string[]
  timings: { candidatesMs: number; verifyMs: number }
}

export interface EvidenceIndexStatus {
  running: boolean
  generationId?: string
  sourceWatermark?: number
  latestWatermark?: number
  sourceCount?: number
  chunkCount?: number
  semantic?: boolean
}

export type EvidenceRebuildStatus = 'ready' | 'busy' | 'cancelled' | 'model-unavailable' | 'unavailable'
