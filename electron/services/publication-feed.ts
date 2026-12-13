import { SaxesParser } from 'saxes'
import type { SiteItem, SiteSnapshot } from '../../src/shared/publication-sites'

const namespace = 'http://www.w3.org/2005/Atom'
const code = /^n[0-9]{4}[a-z]{1,2}$/i

function field(value: unknown, max = 512): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('invalid')
  return value.trim()
}

/** 仅支持公开、无凭据的 HTTPS 地址。作品编号固定映射至官方查询接口。 */
export function resolveSite(input: string) {
  const value = field(input, 2048)
  const url = new URL(code.test(value) ? 'https://ncode.syosetu.com/' + value : value)
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash
    || !url.hostname.includes('.') || !/^[a-z0-9.-]+$/.test(url.hostname)) throw new Error('invalid')
  if (url.hostname !== 'ncode.syosetu.com') return { address: url.href, endpoint: url, ncode: '' }
  const ncode = url.pathname.split('/')[1].toLowerCase()
  if (!code.test(ncode)) throw new Error('invalid')
  const endpoint = new URL('https://api.syosetu.com/novelapi/api/?out=json&of=t-n-w-gl-ga-nu')
  endpoint.searchParams.set('ncode', ncode)
  return { address: 'https://ncode.syosetu.com/' + ncode + '/', endpoint, ncode }
}

function linkFor(raw: string, address: string) {
  try {
    const link = new URL(raw, address)
    if (link.protocol === 'https:' && !link.username && !link.password && !link.search && !link.hash && link.href.length <= 2048) return link.href
  } catch { /* 无效链接不影响其他条目 */ }
  return ''
}

/** 流式解析，不解析外部实体、不执行 HTML。仅采集直接子字段，永不把 content 当作摘要。 */
export type AtomBody = { raw: string; html: boolean }
export function parseAtom(xml: string, address: string, bodies?: Map<string, AtomBody>): SiteSnapshot {
  const parser = new SaxesParser({ xmlns: true })
  const path: string[] = []
  const entries = new Map<string, SiteItem>()
  const feed = { id: '', title: '', author: '' }
  let entry: SiteItem | undefined
  let text = ''
  let body: AtomBody | undefined
  parser.on('doctype', () => { throw new Error('invalid') })
  parser.on('opentag', tag => {
    path.push(tag.uri === namespace ? tag.local : '-')
    if (path.length > 48 || path[0] !== 'feed') throw new Error('invalid')
    const key = path.join('/')
    text = ''
    if (key === 'feed/entry') entry = { id: '', title: '', updated: '', summary: '', link: '' }
    // 只允许内嵌文本或转义 HTML。外链、二进制和嵌套标记不作为获准全文。
    if (entry && bodies && key === 'feed/entry/content') {
      const type = tag.attributes.type?.value ?? 'text'
      if (!tag.attributes.src && ['text', 'html', 'text/plain', 'text/html'].includes(type)) {
        body = { raw: '', html: type.endsWith('html') }
      }
    }
    if (key.startsWith('feed/entry/content/')) body = undefined
    if (entry && key === 'feed/entry/link') {
      const { href, rel } = tag.attributes
      if (href && (!rel || rel.value === 'alternate')) entry.link = linkFor(href.value, address)
    }
  })
  const append = (value: string) => {
    if (body && path.length === 3 && path[2] === 'content') body.raw += value
    if (text.length < 4096) text += value.slice(0, 4096)
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => {
    const key = path.join('/')
    if (key === 'feed/id') feed.id = field(text, 2048)
    if (key === 'feed/title') feed.title = field(text)
    if (key === 'feed/author/name') feed.author = text.trim().slice(0, 256)
    if (entry) {
      if (key === 'feed/entry/id') entry.id = field(text, 2048)
      if (key === 'feed/entry/title') entry.title = field(text)
      if (key === 'feed/entry/updated') entry.updated = new Date(field(text, 64)).toISOString()
      if (key === 'feed/entry/summary') entry.summary = text.trim().slice(0, 2000)
      if (key === 'feed/entry') {
        if (!entry.id || !entry.title || !entry.updated) throw new Error('invalid')
        const old = entries.get(entry.id)
        if (!old || entry.updated >= old.updated) {
          entries.set(entry.id, entry)
          if (body?.raw.trim()) bodies?.set(entry.id, body)
          else bodies?.delete(entry.id)
        }
        body = undefined
        entry = undefined
      }
    }
    path.pop()
    text = ''
  })
  parser.write(xml).close()
  return { kind: 'atom', address, work: field(feed.id, 2048), title: field(feed.title), author: feed.author, items: [...entries.values()] }
}

/** 官方列表首项只有命中数。话数变化仅形成作品级更新，不推测章节编号。 */
export function parseSite(raw: string, site: ReturnType<typeof resolveSite>): SiteSnapshot {
  const { ncode, address } = site
  if (!ncode) return parseAtom(raw, address)
  const [, book] = JSON.parse(raw)
  if (field(book.ncode).toLowerCase() !== ncode || !Number.isSafeInteger(book.general_all_no) || book.general_all_no < 0) throw new Error('invalid')
  const title = field(book.title)
  return { kind: 'narou', address, work: ncode, title, author: field(book.writer), episodes: book.general_all_no,
    items: [{ id: ncode, title, updated: field(book.novelupdated_at ?? book.general_lastup, 64), summary: '', link: address }] }
}
