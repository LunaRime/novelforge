/** 章号只表示开场时的知识上界。人物身份始终跟随已保存角色卡的 UID。 */
export interface TavernSetup {
  characterUid: string
  chapter: number
  place: string
  author: string
  goal: string
  budget: number
  conversationId?: string
}

export type TavernKind = 'speech' | 'action' | 'scene'
export interface TavernTurn {
  id: string
  seq: number
  kind: TavernKind
  text: string
  speaker: string
  status: 'pending' | 'answered' | 'skipped'
  reply: string | null
  taskId: string | null
  modelId: string | null
  sourceHash: string | null
}

export interface TavernSummary {
  id: string
  place: string
  characterUid: string
  name: string
  closed: boolean
}

export interface TavernTable extends TavernSetup, TavernSummary {
  storyBranchId: 'main'
  revision: number
  calls: number
  turns: TavernTurn[]
}

type Cursor = { id: string; revision: number }
export type TavernCommand =
  | { type: 'create'; setup: TavernSetup }
  | (Cursor & { type: 'send'; kind: TavernKind; text: string; modelId: string | null })
  | (Cursor & { type: 'retry'; modelId: string })
  | (Cursor & { type: 'answer'; taskId: string; reply: string })
  | (Cursor & { type: 'skip' | 'close' })

export interface TavernContext {
  name: string
  tone: string[]
  evidence: string
  rules?: import('./character-planning').ChapterCharacterRules
  sourceHash: string
}

export type TavernScope = { projectPath: string; writeToken: string }
export type TavernResult = { table: TavernTable; context?: TavernContext }
export interface TavernLobby {
  characters: { uid: string; name: string }[]
  tables: TavernSummary[]
}
