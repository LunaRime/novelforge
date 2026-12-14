import type { SiteScope } from './publication-sites'

export type SubmissionScope = SiteScope | { token: string }
export type WPAction = 'draft' | 'pending' | 'publish'
export type Destination =
  | { site: 'fanqie' | 'yuewen'; account: string; book: string; cover: boolean; coverVersion?: string }
  | { site: 'wordpress'; address: string; username: string; password: string; category: number; action: WPAction; coverVersion?: string }
export type ReceiptState = WPAction | 'exported' | 'received' | 'returned' | 'check' | 'queued'
export interface Receipt {
  id: string
  target: string
  action: WPAction | 'exported'
  chapter: number
  title: string
  revision: string
  hash: string
  cover?: string
  coverVersion?: string
  coverFormat?: 'jpeg' | 'png'
  mediaId?: number
  state: ReceiptState
  at: number
  remote?: number
  feedback?: string
  proposal?: string
}
export interface SubmissionPreview {
  token: string
  items: { receipt: Receipt; text: string }[]
  cover?: string
}
export type SubmissionCommand =
  | { op: 'preview'; destination: Destination; chapters: number[] }
  | { op: 'history' }
  | { op: 'official'; site: 'fanqie' | 'yuewen' }
  | { op: 'send'; token: string; id: string; retry?: boolean }
  | { op: 'verify'; id: string; remote: number; destination: Extract<Destination, { site: 'wordpress' }> }
  | { op: 'record'; id: string; state: 'received' | 'pending' | 'publish' | 'returned'; feedback: string }
  | { op: 'proposal'; id: string; text: string }
  | { op: 'forget'; token: string }

export type SubmissionResult = { ok: true; history: Receipt[]; preview?: SubmissionPreview } |
  { ok: false; reason: 'changed' | 'cancel' | 'check' | 'invalid' }
