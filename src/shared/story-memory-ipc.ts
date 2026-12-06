import type { StoryMemoryFactView } from '../core'

export interface ChapterCharacterContextRequest {
  projectPath: string
  writeToken: string
  characterName?: string
  povEntityId?: string
}

export interface CharacterEvidenceScope {
  targetChapter: number
  useCharacterPov: boolean
}

export type StoryMemoryJobStatus = 'pending' | 'running' | 'committed' | 'failed' | 'obsolete'
export type StoryMemoryConflictChoice = 'keep-current' | 'accept-candidate'

export interface StoryMemoryStatusView {
  enabled: boolean
  sourceWatermark: number
  reconciling?: boolean
  jobs: { id: string; status: StoryMemoryJobStatus; attempts: number; storySeq: number; errorCode?: string }[]
  facts: StoryMemoryFactView[]
  conflicts: { candidate: StoryMemoryFactView; current: StoryMemoryFactView }[]
  legacy: { id: string; name: string }[]
  hierarchy: { kind: 'arc' | 'volume' | 'book'; key: string; entries?: { text: string }[] }[]
}

export type StoryMemoryRunResult = { status: 'disabled' | 'idle' | 'committed' | 'failed' | 'obsolete' | 'unavailable' | 'model-required' | 'busy' }
