export type SiteScope = { projectPath: string; writeToken: string }
export interface SiteItem {
  id: string
  title: string
  updated: string
  summary: string
  link: string
  missing?: boolean
}
export interface SiteSnapshot {
  kind: 'atom' | 'narou'
  work: string
  title: string
  author: string
  address: string
  episodes?: number
  items: SiteItem[]
}
export type SiteIssue = 'invalid' | 'network' | 'limited' | 'identity' | 'permission'
export interface Subscription extends SiteSnapshot {
  id: string
  paused: boolean
  last: number
  next: number
  issue?: SiteIssue
  changed: string[]
}
export type SiteCommand =
  | { type: 'open' | 'poll' }
  | { type: 'preview'; address: string }
  | { type: 'resume'; id: string; address: string }
  | { type: 'subscribe' | 'refresh' | 'pause' | 'remove'; id: string }
export interface SiteResult {
  sites?: Subscription[]
  manual?: number
  preview?: { id: string; snapshot: SiteSnapshot }
  notices?: string[]
  issue?: SiteIssue
}
