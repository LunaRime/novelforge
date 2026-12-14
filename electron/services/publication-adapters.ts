import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import type { Catalog, SourceBook, SourceChapter } from '../../src/shared/publication-pull'
import { parseAtom, resolveSite, type AtomBody } from './publication-feed'
import { readSource, SiteFailure } from './publication-network'
import { digest, type SourceText } from './publication-shelf'

const blocks = new Set(['p', 'div', 'br', 'li', 'section', 'blockquote', 'tr', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const omit = new Set(['script', 'style', 'iframe', 'svg', 'math', 'object', 'template', 'noscript', 'audio', 'video', 'form'])

/** 只遍历离线语法树，无浏览器 DOM、脚本和外部资源。保留段落边界和中文全角缩进。 */
export function sourceText(raw: string, html: boolean): SourceText {
  if (!html) return { raw, clean: raw.replace(/\r\n?/g, '\n') }
  const parts: string[] = []
  function walk(node: DefaultTreeAdapterMap['node'], depth: number) {
    if (depth > 100) throw new SiteFailure('invalid')
    if ('value' in node) { parts.push(node.value); return }
    if (omit.has(node.nodeName)) return
    const block = blocks.has(node.nodeName)
    if (block) parts.push('\n')
    if ('childNodes' in node) for (const child of node.childNodes) walk(child, depth + 1)
    if (block && node.nodeName !== 'br') parts.push('\n')
  }
  walk(parseFragment(raw), 0)
  const clean = parts.join('').split('\n').map(line => line.trimEnd()).filter(line => line.trim()).join('\n')
  return { raw, clean }
}

export async function atomCatalog(address: string, subscription: string, work: string) {
  const site = resolveSite(address)
  if (site.ncode) throw new SiteFailure('permission')
  const xml = await readSource(site.endpoint)
  const bodies = new Map<string, AtomBody>()
  const snapshot = parseAtom(xml.text, site.address, bodies)
  if (snapshot.work !== work) throw new SiteFailure('identity')
  const { title, author } = snapshot
  const book: SourceBook = { address, title, author, work, binding: { subscription, kind: 'atom' },
    key: digest(JSON.stringify(['atom', address, work])) }
  // 目录不含正文。仅在本次操作期间保留响应，摘要不能作为正文回退。
  const chapters = snapshot.items.map(({ id, title, updated }, i) => ({
    id, title, updated, chapter: i + 1, available: bodies.has(id),
  }))
  return { catalog: { book, chapters, page: 1, pages: 1 }, bodies }
}

interface Post {
  id: number
  author: number
  categories: number[]
  modified_gmt: string
  status: string
  title: { rendered: string }
  content?: { protected?: boolean; rendered?: string }
}

function positive(value: number) {
  if (!Number.isSafeInteger(value) || value < 1) throw new SiteFailure('invalid')
  return value
}

function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw new SiteFailure('invalid')
  return value
}

/** 应用密码只在本次连接闭包内使用。站点、账号和作品专属分类共同确定来源身份。 */
export async function connectWordPress(input: { address: string; username: string; password: string; category: number }, action?: 'draft' | 'pending' | 'publish') {
  const { endpoint, ncode } = resolveSite(input.address)
  if (ncode || endpoint.pathname !== '/' || !input.username.trim() || input.username.includes(':') || !input.password
    || input.username.length > 256 || input.password.length > 512) throw new SiteFailure('invalid')
  const category = positive(input.category)
  const origin = endpoint.origin
  const header = 'Basic ' + Buffer.from(input.username.trim() + ':' + input.password).toString('base64')
  const call = async (path: string, params: Record<string, string>, post?: import('./publication-network').SitePost) => {
    const url = new URL('/wp-json/wp/v2/' + path, origin)
    url.search = new URLSearchParams(params).toString()
    const response = await readSource(url, { origin, header }, post)
    return { data: JSON.parse(response.text), pages: response.pages }
  }
  const user = (await call('users/me', action ? { context: 'edit', _fields: 'id,name,capabilities' } : { _fields: 'id,name' })).data
  if (action && (!['draft', 'pending', 'publish'].includes(action) || user.capabilities?.edit_posts !== true
    || (action === 'publish' && user.capabilities.publish_posts !== true))) throw new SiteFailure('permission')
  const account = positive(user.id)
  const group = (await call('categories/' + category, { _fields: 'id,name' })).data
  if (group.id !== category) throw new SiteFailure('identity')
  const book: SourceBook = {
    key: digest(JSON.stringify(['wordpress', origin, account, category])), address: origin, title: label(group.name),
    author: label(user.name), work: String(category), binding: { kind: 'wordpress', account, category },
  }
  const filter = { author: String(account), categories: String(category), status: 'publish', order: 'asc', orderby: 'id' }
  const fields = 'id,title,author,categories,status,modified_gmt,content.protected'
  function validate(post: Post) {
    if (post.author !== account || !post.categories.includes(category) || post.status !== 'publish') throw new SiteFailure('identity')
    return { id: String(positive(post.id)), title: sourceText(label(post.title.rendered), true).clean,
      updated: label(post.modified_gmt), available: post.content?.protected === false }
  }
  return {
    book,
    canUpload: !!action && user.capabilities?.upload_files === true,
    async uploadCover(media: Buffer, format: 'png' | 'jpeg', beforeSend: () => Promise<void>) {
      if (!action || user.capabilities?.upload_files !== true) throw new SiteFailure('permission')
      const { data } = await call('media', { _fields: 'id,author,mime_type' }, { media, format, beforeSend })
      if (data.author !== account || data.mime_type !== 'image/' + format) throw new SiteFailure('identity')
      return positive(data.id)
    },
    /** 对账读取编辑态原文，不能凭标题或公开渲染结果认领文章。 */
    async article(expected: { title: string; hash: string; slug: string; mediaId?: number }, remote?: number,
      send?: { text: string; beforeSend: () => void | Promise<void> }) {
      if (!action || (!send && !remote)) throw new SiteFailure('permission')
      const path = remote === undefined ? 'posts' : 'posts/' + positive(remote)
      const { data } = await call(path, { context: 'edit', _fields: 'id,author,categories,status,title,content,slug,featured_media' },
        send && { beforeSend: send.beforeSend, json: JSON.stringify({ title: expected.title, content: send.text,
          slug: expected.slug, categories: [category], status: action, author: account, featured_media: expected.mediaId }) })
      if ((expected.mediaId !== undefined && data.featured_media !== positive(expected.mediaId))
        || (remote && data.id !== remote) || data.author !== account || !Array.isArray(data.categories)
        || !data.categories.includes(category) || data.slug !== expected.slug || data.title?.raw !== expected.title
        || typeof data.content?.raw !== 'string' || digest(data.content.raw) !== expected.hash
        || (data.status !== 'draft' && data.status !== 'pending' && data.status !== 'publish')) throw new SiteFailure('identity')
      return { remote: positive(data.id), state: data.status as 'draft' | 'pending' | 'publish' }
    },
    async page(page: number) {
      const { data, pages } = await call('posts', { ...filter, page: String(positive(page)), per_page: '100', _fields: fields })
      if (!Array.isArray(data) || !Number.isSafeInteger(pages) || pages < 0 || pages > 1000 || data.length > 100) throw new SiteFailure('invalid')
      return { chapters: data.map(validate), pages: Math.max(1, pages) }
    },
    async download(entries: SourceChapter[]) {
      // 正文按预览冻结的文章 ID 取回，列表顺序变化不能导致串章。
      const include = entries.map(entry => positive(Number(entry.id))).join(',')
      const { data } = await call('posts', { ...filter, include, per_page: String(entries.length), _fields: fields + ',content.rendered' })
      if (!Array.isArray(data) || data.length !== entries.length) throw new SiteFailure('permission')
      return entries.map(entry => {
        const post: Post | undefined = data.find(p => String(p.id) === entry.id)
        if (!post || !post.content?.rendered) throw new SiteFailure('permission')
        const current = validate(post)
        if (!current.available || current.updated !== entry.updated || current.title !== entry.title) throw new SiteFailure('identity')
        return sourceText(post.content.rendered, true)
      })
    },
  }
}

export function extendCatalog(previous: Catalog, page: { chapters: Omit<SourceChapter, 'chapter'>[]; pages: number }): Catalog {
  if (previous.page && previous.pages !== page.pages) throw new SiteFailure('identity')
  const chapters = [...previous.chapters]
  for (const entry of page.chapters) {
    if (Number(entry.id) <= Number(chapters.at(-1)?.id ?? 0)) throw new SiteFailure('identity')
    chapters.push({ ...entry, chapter: chapters.length + 1 })
  }
  return { ...previous, page: previous.page + 1, pages: page.pages, chapters }
}
