import type { Catalog, DomesticSite, PullCommand } from '../../src/shared/publication-pull'
import { SiteFailure } from './publication-network'
import { digest, type SourceText } from './publication-shelf'

/** 仅打开预设的官方页面。作品链接用于本地标识，绝不把输入地址直接交给系统浏览器。 */
export function authorPortal(site: DomesticSite) {
  if (site === 'fanqie') return 'https://fanqienovel.com/writer/zone'
  if (site === 'yuewen') return 'https://www.yuewen.com/app/?type=appzj'
  throw new SiteFailure('invalid')
}

export function domesticCatalog(cmd: Extract<PullCommand, { type: 'manual' }>) {
  const { site, status, chapters } = cmd
  const title = cmd.title.trim()
  const author = cmd.author.trim()
  const value = cmd.work.trim()
  const address = authorPortal(site)
  // 作品号是字符串。番茄长编号不能转换为 JS 数值，否则相邻作品可能映射到同一个来源。
  const link = site === 'fanqie' ? /^https:\/\/fanqienovel\.com\/page\/(\d{1,32})\/?$/i
    : /^https:\/\/(?:www\.)?qidian\.com\/book\/(\d{1,32})\/?$/i
  const work = link.exec(value)?.[1] ?? value
  if (!/^[0-9]{1,32}$/.test(work) || !title || title.length > 256 || !author || author.length > 128
    || !['draft', 'review', 'published', 'returned'].includes(status) || !Array.isArray(chapters)
    || !chapters.length || chapters.length > 10000) throw new SiteFailure('invalid')
  const key = digest(JSON.stringify([site, author, work]))
  const texts = new Map<string, SourceText>()
  let size = 0
  const catalog: Catalog = {
    book: { key, work, address, author, title, binding: { kind: site, status } },
    page: 1, pages: 1, chapters: chapters.map(row => {
      const id = String(row.number)
      if (!Number.isSafeInteger(row.number) || row.number < 1 || texts.has(id) || row.title.length > 512
        || !row.content.trim() || row.content.length > 1000000 || (size += row.content.length) > 32000000) {
        throw new SiteFailure('invalid')
      }
      const clean = row.content.replace(/\r\n?/g, '\n')
      texts.set(id, { raw: row.content, clean })
      return { id, title: row.title.trim(), chapter: row.number, updated: digest(clean), available: true }
    }).sort((a, b) => a.chapter - b.chapter),
  }
  return { catalog, texts }
}
