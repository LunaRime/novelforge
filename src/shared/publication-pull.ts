import type { SiteIssue } from './publication-sites'

export type DomesticSite = 'fanqie' | 'yuewen'
export type PublicationStatus = 'draft' | 'review' | 'published' | 'returned'
export type Manuscript = { number: number; title: string; content: string }
export interface SourceBook {
  key: string
  address: string
  title: string
  author: string
  work: string
  binding: { kind: 'atom'; subscription: string } | { kind: 'wordpress'; account: number; category: number }
    | { kind: DomesticSite; status: PublicationStatus }
}
export interface SourceChapter {
  id: string
  title: string
  updated: string
  available: boolean
  chapter: number
}
export interface Catalog {
  book: SourceBook
  chapters: SourceChapter[]
  pages: number
  page: number
}
export type PullJob = {
  id: string
  book: SourceBook
  chapters: SourceChapter[]
  cursor: number
  approvedAt: number
  retryAt?: number
}
export type SourceVersion = {
  id: string
  book: SourceBook
  entry: SourceChapter
  fetched: number
  approvedAt: number
  rawHash: string
  hash: string
  missing?: boolean
}
export interface Shelf {
  jobs: PullJob[]
  versions: SourceVersion[]
}
export interface SourceComparison {
  draftId: number
  expectedUpdatedAt: number
  expectedHash: string
  local: string
  baseline?: string
  conflict: boolean
}
export type PullCommand =
  | { type: 'shelf' }
  | { type: 'official'; site: DomesticSite }
  | { type: 'manual'; site: DomesticSite; work: string; title: string; author: string; status: PublicationStatus; chapters: Manuscript[] }
  | { type: 'atom'; id: string }
  | { type: 'login'; address: string; category: number; username: string; password: string }
  | { type: 'catalog'; session: string }
  | { type: 'start'; session: string; ids: string[]; approved: true }
  | { type: 'step'; id: string; session?: string }
  | { type: 'discard' | 'read'; id: string }
  | { type: 'compare'; id: string; draftId: number }
  | { type: 'propose'; id: string; draftId: number; expectedHash: string; expectedUpdatedAt: number }
  | { type: 'import'; ids: string[] }
  | { type: 'logout'; session: string }
export type PullResult = {
  shelf?: Shelf
  session?: string
  catalog?: Catalog
  job?: PullJob
  body?: string
  comparison?: SourceComparison
  proposalId?: number
  chapters?: { number: number; title: string; content: string; wordCount: number }[]
  issue?: SiteIssue | 'stale' | 'unavailable' | 'failed'
  retryAt?: number
}

/** 章节号沿目录顺序映射，范围两端都包含。摘要和受限章节不进入下载队列。 */
export function pullRange(catalog: Catalog, shelf: Shelf, from: number, to: number, changes: boolean) {
  const known = new Map<string, SourceVersion>()
  for (const version of shelf.versions) {
    if (version.book.key === catalog.book.key && !known.has(version.entry.id)) known.set(version.entry.id, version)
  }
  return catalog.chapters.filter(entry => entry.available && entry.chapter >= from && entry.chapter <= to
    && (!changes || known.get(entry.id)?.entry.updated !== entry.updated || known.get(entry.id)?.entry.title !== entry.title))
}
