/** 章号只表示开场时的知识上界。人物身份始终跟随已保存角色卡的 UID。 */
export interface TavernSetup {
  guests?: string[]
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
  responder?: string | null
  privateTo?: string | null
  departing?: string | null
  remaining?: string[]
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
  parentBranchId?: string | null
  forkEventId?: string | null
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
  | (Cursor & { type: 'send'; kind: TavernKind; text: string; modelId: string | null; target?: string; whisper?: boolean; everyone?: boolean })
  | (Cursor & { type: 'leave'; uid: string })
  | (Cursor & { type: 'fork'; eventId: string; regenerate?: boolean })
  | (Cursor & { type: 'retry'; modelId: string })
  | (Cursor & { type: 'answer'; taskId: string; reply: string })
  | (Cursor & { type: 'skip' | 'close' })

export interface TavernContext {
  cast?: { uid: string; name: string }[]
  uid?: string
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

/** 在席顺序只依赖本分支已经发生的离场事件。 */
export function presentSeats(table: TavernTable): string[] {
  const gone = new Set(table.turns.map(turn => turn.departing))
  return [table.characterUid, ...(table.guests ?? [])].filter(uid => !gone.has(uid))
}

/** 轮转跳过离场者。点名和耳语都不能绕过在席检查。 */
export function nextSeat(table: TavernTable, cmd: Extract<TavernCommand, { type: 'send' }>): string {
  const seats = presentSeats(table)
  if (!seats.length || (cmd.target !== undefined && !seats.includes(cmd.target))
    || (cmd.whisper && !cmd.target) || (cmd.everyone && (cmd.target !== undefined || cmd.whisper || !cmd.modelId))) {
    throw new Error('Invalid tavern audience')
  }
  if (cmd.target) return cmd.target
  if (cmd.everyone) return seats[0]
  const previous = [...table.turns].reverse().find(turn => turn.reply && !turn.privateTo)
  // 上一位可能刚刚离场，仍从其原席位向后找，避免中间席离场后跳过末席。
  const order = [table.characterUid, ...(table.guests ?? [])]
  const start = order.indexOf(previous?.responder ?? '') + 1
  return order.slice(start).find(uid => seats.includes(uid)) ?? seats[0]
}

/** 同一事件的发言和回应可分别选取。始终按时间线排序，保留原句和换行。 */
export function tavernLines(table: TavernTable) {
  return table.turns.flatMap(turn => turn.departing || turn.status === 'pending' ? [] :
    (['text', 'reply'] as const).flatMap(part => {
      const text = turn[part]
      return text ? [{ key: turn.id + '/' + part, text, seq: turn.seq,
        speaker: part === 'reply' ? turn.speaker : table.author, privateTo: turn.privateTo }] : []
    }))
}

export interface TavernTransfer {
  tableId: string
  keys: string[]
  excerpt: string
  target: { draftId: number; expectedHash: string; expectedUpdatedAt: number } | null
}

export interface TavernReceipt extends TavernTransfer {
  operationId: string
  contentHash: string
  proposalId: number | null
}

export function tavernAddition(base: string, excerpt: string) {
  return (base ? '\n\n' : '') + excerpt
}
