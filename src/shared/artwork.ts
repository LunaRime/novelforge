import type { SiteScope } from './publication-sites'

export type ArtScope = SiteScope | { token: string }
export interface Excerpt {
  locator: string
  chapter: number
  dirty: boolean
  from: number
  to: number
  quote: string
  before: string
  after: string
  revision: string
}
export interface Anchor extends Excerpt { hash: string; branch: string }
export interface ArtJob {
  id: string
  created: number
  state: 'queued' | 'submitted' | 'fetching' | 'saved' | 'check' | 'paused' | 'failed'
  model: string
  prompt: string
  seed: number
  template: 'sd-v1' | 'bfl-v1'
  cloud?: import('./artwork-cloud').CloudReceipt
  width: number
  height: number
  anchor?: Anchor
  remote?: string
  image?: string
  adopted?: boolean
}
export type ArtCommand =
  | { op: 'cover'; command: import('./cover-design').CoverCommand }
  | { op: 'list' | 'models' }
  | { op: 'create'; id: string; prompt: string; model: string; cloud?: import('./artwork-cloud').CloudRequest; excerpt?: Excerpt }
  | { op: 'poll' | 'pause' | 'resume' | 'image' | 'export' | 'chapter' | 'adopt' | 'detach'; id: string }
  | { op: 'bind'; id: string; excerpt: Excerpt }
export type ArtResult = { cover?: import('./cover-design').CoverResult; jobs: ArtJob[]; models?: string[]; png?: string; position?: number | null; error?: 'budget' | 'credential' | 'cloud' | 'expired' | 'size' | 'local' | 'invalid' | 'model' | 'storage' | 'cancel' }

/** CodeMirror 与 textarea 都按 UTF-16 计数。只把选文和短上下文交给主进程。 */
export async function captureExcerpt(text: string, from: number, to: number, locator: string, chapter: number, dirty: boolean): Promise<Excerpt> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  const revision = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
  return { locator, chapter, dirty, from, to, revision, quote: text.slice(from, to),
    before: text.slice(Math.max(0, from - 24), from), after: text.slice(to, to + 24) }
}

/** 同版本按偏移定位，改稿后只接受唯一且前后上下文匹配的原句。 */
export function locateExcerpt(anchor: Excerpt, text: string, revision: string) {
  const { from, to, quote, before, after } = anchor
  if (!quote) return null
  if (anchor.revision === revision) return text.slice(from, to) === quote ? from : null
  const start = text.indexOf(quote)
  const end = start + quote.length
  if (start < 0 || text.indexOf(quote, start + 1) >= 0 || (!before && !after)
    || !text.slice(0, start).endsWith(before) || !text.slice(end).startsWith(after)) return null
  return start
}
