import { randomUUID } from 'node:crypto'
import { shell } from 'electron'
import type { Catalog, PullCommand, PullResult } from '../../src/shared/publication-pull'
import type { SiteScope } from '../../src/shared/publication-sites'
import { guardedHandle } from '../security/ipc-guard'
import { atomCatalog, connectWordPress, extendCatalog, sourceText } from '../services/publication-adapters'
import { compareSource } from '../services/publication-compare'
import { authorPortal, domesticCatalog } from '../services/publication-domestic'
import { SiteFailure } from '../services/publication-network'
import type { SourceText } from '../services/publication-shelf'
import { accessSites, currentSiteProject, siteGrant } from './publication-sites-controller'

type Session = {
  catalog: Catalog
  client?: Awaited<ReturnType<typeof connectWordPress>>
  texts?: Map<string, SourceText>
}
let active: { key: string; token: string; data: Session; timer: NodeJS.Timeout } | undefined

function forget() {
  clearTimeout(active?.timer)
  active = undefined
}

/** 每次显式预览生成一个短时会话，站点应用密码不进入任务、日志、项目或返回值。 */
function remember(scope: SiteScope, data: Session) {
  currentSiteProject(scope)
  forget()
  const key = randomUUID()
  active = { key, token: scope.writeToken, data, timer: setTimeout(forget, 30 * 60_000).unref() }
  return { session: key, catalog: data.catalog }
}

function session(scope: SiteScope, key?: string) {
  currentSiteProject(scope)
  if (!active || active.token !== scope.writeToken || active.key !== key) throw new SiteFailure('permission')
  return active.data
}

function subscribed(scope: SiteScope, id: string) {
  const site = accessSites(scope, false, (db, owner) => {
    const row = db.list().find(item => item.id === id)
    if (row?.kind === 'atom' && !row.paused && siteGrant(scope, owner, row.address, 'check')) return row
  })
  if (!site) throw new SiteFailure('permission')
  if (site.issue === 'limited' && site.next > Date.now()) throw new SiteFailure('limited', site.next)
  return site
}

async function execute(scope: SiteScope, cmd: PullCommand): Promise<PullResult> {
  currentSiteProject(scope)
  if (active && active.token !== scope.writeToken) forget()
  if (cmd.type === 'official') {
    await shell.openExternal(authorPortal(cmd.site))
    return {}
  }
  if (cmd.type === 'logout') {
    if (active?.key === cmd.session) forget()
    return {}
  }
  if (cmd.type === 'manual') return remember(scope, domesticCatalog(cmd))
  if (cmd.type === 'login') {
    const client = await connectWordPress(cmd)
    return remember(scope, { client, catalog: { book: client.book, page: 0, pages: 1, chapters: [] } })
  }
  if (cmd.type === 'atom') {
    const row = subscribed(scope, cmd.id)
    const { catalog, bodies } = await atomCatalog(row.address, row.id, row.work)
    if (subscribed(scope, cmd.id).revision !== row.revision) return { issue: 'stale' }
    const texts = new Map<string, SourceText>()
    for (const [id, value] of bodies) texts.set(id, sourceText(value.raw, value.html))
    for (const entry of catalog.chapters) entry.available = !!texts.get(entry.id)?.clean.trim()
    return remember(scope, { catalog, texts })
  }
  if (cmd.type === 'catalog') {
    const state = session(scope, cmd.session)
    if (!state.client || state.catalog.page >= state.catalog.pages) return { issue: 'invalid' }
    const before = state.catalog
    const next = await state.client.page(before.page + 1)
    if (session(scope, cmd.session).catalog !== before) return { issue: 'stale' }
    state.catalog = extendCatalog(before, next)
    accessSites(scope, true, db => db.shelf.reconcile(state.catalog))
    return { catalog: state.catalog }
  }
  if (cmd.type === 'step') {
    const state = session(scope, cmd.session)
    const job = accessSites(scope, false, db => db.shelf.job(cmd.id))
    if (!job || job.book.key !== state.catalog.book.key || job.book.binding.kind !== state.catalog.book.binding.kind) return { issue: 'identity' }
    if (job.retryAt && job.retryAt > Date.now()) return { issue: 'limited', retryAt: job.retryAt }
    if (job.book.binding.kind === 'atom') subscribed(scope, job.book.binding.subscription)
    const entries = job.chapters.slice(job.cursor, job.cursor + (state.client ? 10 : 50))
    // 重开后重新核实本次会话的目录和许可，不能把另一个站、账号或改过的章节塞进原任务。
    const catalog = new Map(state.catalog.chapters.map(item => [item.id, item]))
    for (const entry of entries) {
      const found = catalog.get(entry.id)
      if (!found?.available || found.updated !== entry.updated || found.title !== entry.title) return { issue: 'stale' }
    }
    const texts = state.client ? await state.client.download(entries) : entries.map(entry => {
      const text = state.texts?.get(entry.id)
      if (!text) throw new SiteFailure('permission')
      return text
    })
    session(scope, cmd.session)
    return accessSites(scope, false, db => {
      const next = db.shelf.append(job, texts, Date.now())
      return next ? { job: next } : { shelf: db.shelf.list() }
    }) ?? { issue: 'stale' }
  }
  return accessSites<PullResult>(scope, true, ({ shelf }) => {
    if (cmd.type === 'start') {
      const { catalog } = session(scope, cmd.session)
      if (cmd.approved !== true || !Array.isArray(cmd.ids)) return { issue: 'invalid' }
      if (catalog.book.binding.kind === 'atom') subscribed(scope, catalog.book.binding.subscription)
      return { job: shelf.start(catalog, cmd.ids) }
    }
    if (cmd.type === 'read') return { body: shelf.read(shelf.version(cmd.id).hash) }
    if (cmd.type === 'compare' || cmd.type === 'propose') return compareSource(shelf, cmd)
    if (cmd.type === 'import') {
      if (!Array.isArray(cmd.ids) || !cmd.ids.length || cmd.ids.length > 10000) return { issue: 'invalid' }
      const rows = cmd.ids.map(id => shelf.version(id))
      if (rows.some(row => row.book.binding.kind === 'atom' || row.book.key !== rows[0].book.key)
        || new Set(rows.map(row => row.entry.chapter)).size !== rows.length) return { issue: 'permission' }
      let size = 0
      return { chapters: rows.sort((a, b) => a.entry.chapter - b.entry.chapter).map(row => {
        const content = shelf.read(row.hash)
        size += content.length
        if (size > 32000000) throw new SiteFailure('invalid')
        return { content, number: row.entry.chapter, title: row.entry.title, wordCount: content.replace(/\s/g, '').length }
      }) }
    }
    if (cmd.type === 'discard') shelf.discard(cmd.id)
    return { shelf: shelf.list() }
  }) ?? { issue: 'failed' }
}

export async function pullCommand(scope: SiteScope, cmd: PullCommand): Promise<PullResult> {
  try { return await execute(scope, cmd) }
  catch (error) {
    if (error instanceof SiteFailure) {
      if (cmd.type === 'step' && error.until) {
        try { accessSites(scope, false, db => db.shelf.delay(cmd.id, error.until)) }
        catch { return { issue: 'stale' } }
      }
      return { issue: error.issue, retryAt: error.until }
    }
    return { issue: 'failed' }
  }
}

export function registerPullController() {
  guardedHandle('sites:pull', (_event, scope: SiteScope, cmd: PullCommand) => pullCommand(scope, cmd))
}
