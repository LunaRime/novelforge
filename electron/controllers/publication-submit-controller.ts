import { artworkStore } from '../services/artwork-store'
import { getProjectDataDir } from '../utils/config-utils'
import { authorPortal } from '../services/publication-domestic'
import { dialog, shell } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import type { Receipt, SubmissionCommand, SubmissionResult, SubmissionScope, WPAction } from '../../src/shared/publication-submit'
import { guardedHandle } from '../security/ipc-guard'
import { captureFileMemorySource } from '../services/memory-source-file'
import { captureSqliteMemorySource } from '../services/memory-source-sqlite'
import { connectWordPress } from '../services/publication-adapters'
import { digest } from '../services/publication-ledger'
import { finalized, type submissionLedger } from '../services/publication-outbox'
import { ZipWriter } from '../utils/zip-writer'
import { accessSitesAt, currentSiteProject } from './publication-sites-controller'

type Ledger = ReturnType<typeof submissionLedger>
type Client = Awaited<ReturnType<typeof connectWordPress>>
type Item = { receipt: Receipt; text: string; change: Awaited<ReturnType<typeof finalized>>[number]['change'] }
type Batch = { projectId: string; token: string; connection: string; client?: Client; items: Item[]; cover?: Buffer; mediaId?: number; expires: number }
const previews = new Map<number, Batch>()
const busy = new Set<string>()
const actions: WPAction[] = ['draft', 'pending', 'publish']

function targetOf(client: Client) {
  const book = client.book
  // 昵称与分类标题可修改，回执身份只使用站点和稳定编号。
  if (book.binding.kind !== 'wordpress') throw new Error('identity')
  return [book.address, '#' + book.binding.account, '#' + book.work].join(' · ')
}

// 纯文本按段落转义，防止正文里的 HTML 和短代码在站点执行。
export function articleText(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\[/g, '&#91;').replace(/\]/g, '&#93;')
}
function slugOf(item: Receipt) {
  return 'nf-' + digest(JSON.stringify([item.target, item.chapter, item.revision, item.title, item.hash]))
}

async function selectCover() {
  const choice = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'PNG', extensions: ['png'] }] })
  if (choice.canceled) throw new Error('cancel')
  const file = choice.filePaths[0]
  const info = await lstat(file)
  if (!info.isFile() || info.size > 5_000_000) throw new Error('cover')
  const data = await readFile(file)
  if (data.length !== info.size || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('cover')
  return data
}

async function execute(sender: number, scope: SubmissionScope, cmd: SubmissionCommand): Promise<SubmissionResult> {
  if (cmd.op === 'forget') {
    if (previews.get(sender)?.token === cmd.token) previews.delete(sender)
    return { ok: true, history: [] }
  }
  if ('token' in scope) {
    if (!scope.token || typeof scope.token !== 'string') throw new Error('scope')
  } else currentSiteProject(scope)
  const sourceReader = 'token' in scope ? captureFileMemorySource(sender, scope.token, true) : captureSqliteMemorySource(true)
  if (!sourceReader) throw new Error('changed')
  const reader = sourceReader
  const { connectionToken: connection, projectId } = reader.scope()
  function ledger<T>(run: (store: Ledger) => T) {
    return accessSitesAt(reader.projectPath, () => reader.scope().projectId, true, db => run(db.outbox))!
  }
  const done = (): SubmissionResult => ({ ok: true, history: ledger(store => store.history()) })
  if (cmd.op === 'history') return done()
  if (cmd.op === 'official') {
    await shell.openExternal(authorPortal(cmd.site))
    return done()
  }
  if (busy.has(projectId)) throw new Error('busy')
  busy.add(projectId)
  try {
    if (cmd.op === 'preview') {
      previews.delete(sender)
      const source = await finalized(reader, cmd.chapters)
      const dest = cmd.destination
      let client: Client | undefined
      let target: string
      let cover: Buffer | undefined
      let coverFormat: Receipt['coverFormat']
      const coverVersion = dest.coverVersion
      if (coverVersion !== undefined) {
        // 只允许作者已采用的当前版本。预览后冻结原字节，切换封面不会改变本批。
        reader.scope()
        const db = artworkStore(reader.projectPath, getProjectDataDir(reader.projectPath), projectId)
        try {
          if (db.covers.list().current !== coverVersion) throw new Error('changed')
          const frozen = db.covers.frozen(coverVersion)
          cover = frozen.bytes
          coverFormat = frozen.version.design.format
        } finally { db.close() }
      }
      let action: Receipt['action'] = 'exported'
      if (dest.site === 'wordpress') {
        if (!actions.includes(dest.action)) throw new Error('action')
        action = dest.action
        client = await connectWordPress(dest, action)
        if (cover && !client.canUpload) throw new Error('invalid')
        target = targetOf(client)
      } else {
        if (!['fanqie', 'yuewen'].includes(dest.site) || [dest.account, dest.book].some(s => !s.trim() || s.length > 120 || s.includes('·'))) throw new Error('target')
        target = [dest.site, dest.account.trim(), dest.book.trim()].join(' · ')
        if (dest.cover && !cover) {
          cover = await selectCover()
          coverFormat = 'png'
        }
      }
      const version = cover && createHash('sha256').update(cover).digest('hex')
      const token = randomUUID()
      const items = source.map(({ chapter, title, body, change }) => {
        const text = client ? articleText(body).split(/\r?\n/).map(line => '<p>' + line + '</p>').join('\n') : body
        const hash = digest(text)
        const revision = change.revisionId
        const heading = client ? articleText(title) : title
        const id = digest(JSON.stringify([projectId, target, chapter, revision, heading, hash, client ? action : token, ...(client && coverVersion ? [coverVersion, version] : [])]))
        const receipt: Receipt = { id, target, chapter, title: heading, hash, revision, action, state: 'queued', cover: version, coverFormat, coverVersion, at: Date.now() }
        return { receipt, text, change }
      })
      reader.scope()
      const batch = { projectId, token, items, client, connection, cover, expires: Date.now() + 900_000 }
      previews.set(sender, batch)
      setTimeout(() => { if (previews.get(sender)?.token === token) previews.delete(sender) }, 900_000).unref()
      return { ok: true, history: ledger(s => s.history()), preview: { token, items: items.map(({ receipt, text }) => ({ receipt, text })),
        cover: cover?.toString('base64') } }
    }
    if (cmd.op === 'send') {
      const batch = previews.get(sender)
      if (!batch || batch.projectId !== projectId || batch.connection !== connection || batch.token !== cmd.token || batch.expires <= Date.now()) throw new Error('changed')
      const { items, client } = batch
      const index = items.findIndex(i => i.receipt.id === cmd.id)
      if (index < 0) throw new Error('invalid')
      const receipts = items.map(i => i.receipt)
      const validate = async (item: Item) => {
        if (previews.get(sender) !== batch || !await reader.readCurrent(item.change)) throw new Error('changed')
      }
      if (!client) {
        const choice = await dialog.showSaveDialog({ defaultPath: 'Threadwren.zip', filters: [{ name: 'ZIP', extensions: ['zip'] }] })
        if (choice.canceled || !choice.filePath) throw new Error('cancel')
        if (!choice.filePath.toLowerCase().endsWith('.zip')) throw new Error('extension')
        const zip = new ZipWriter()
        for (const [i, item] of items.entries()) {
          await validate(item)
          zip.addFile(String(i + 1).padStart(3, '0') + '-chapter-' + item.receipt.chapter + '.txt', item.text)
        }
        if (batch.cover) zip.addFile(receipts[0].coverFormat === 'jpeg' ? 'cover.jpg' : 'cover.png', batch.cover)
        zip.addFile('manifest.json', JSON.stringify(receipts.map(r => ({ ...r, state: 'exported' })), null, 2))
        reader.scope()
        await zip.writeToFile(choice.filePath, true)
        ledger(s => s.exported(receipts))
        previews.delete(sender)
        return done()
      }
      const item = items[index]
      const r = item.receipt
      await validate(item)
      ledger(s => s.queue(receipts))
      // 只有此前章节都拿到目标回执，才允许推进顺序。
      if (ledger(s => receipts.slice(0, index).some(prev => s.latest(prev.id)?.state !== prev.action))) throw new Error('check')
      const prior = ledger(s => s.latest(r.id))
      const history = ledger(s => s.related(r))
      if (prior?.state === r.action) {
        // 同一稿件可能已换过封面，不能用旧回执声称当前封面已送达。
        if (r.cover && (history.some(other => other.state === 'check' || other.state === 'returned')
          || history.find(other => other.remote)?.mediaId !== prior.mediaId)) throw new Error('check')
        if (r.cover) batch.mediaId = prior.mediaId
        return done()
      }
      if (prior?.state !== 'queued' && !(prior?.state === 'check' && cmd.retry === true)) throw new Error('check')
      const expected = { ...r, slug: slugOf(r) }
      // 同一版从草稿送审或公开时沿用文章号，避免再建一篇。远端已编辑则暂停。
      const related = history.filter(other => other.id !== r.id)
      if (related.some(other => other?.state === 'check' || other?.state === 'returned')) throw new Error('check')
      const existing = related.find(other => other.remote)
      const matching = related.find(other => other.cover === r.cover && other.mediaId)
      const mediaId = prior.mediaId ?? batch.mediaId ?? matching?.mediaId
      if (existing?.remote) {
        const actual = await client.article({ ...expected, mediaId: existing.mediaId }, existing.remote)
        if (actual.state === r.action && (!r.cover || (mediaId && mediaId === existing.mediaId))) {
          if (r.cover) batch.mediaId = existing.mediaId
          ledger(s => s.append({ ...r, ...actual, mediaId: existing.mediaId }))
          return done()
        }
        if (actions.indexOf(actual.state) > actions.indexOf(r.action as WPAction)) throw new Error('check')
      }
      await validate(item)
      let claimed = false
      const claim = async () => {
        await validate(item)
        if (previews.get(sender) !== batch || Date.now() >= batch.expires) throw new Error('changed')
        if (!claimed && !ledger(s => s.claim({ ...r, mediaId }, cmd.retry === true))) throw new Error('changed')
        claimed = true
      }
      // 远端媒体与文章分别有回执。断线后复用已确认的媒体号，不重新上传。
      if (batch.cover && r.coverFormat) {
        batch.mediaId = mediaId ?? await client.uploadCover(batch.cover, r.coverFormat, claim)
        if (claimed) ledger(s => s.append({ ...r, state: 'check', mediaId: batch.mediaId }))
      }
      const delivered = { ...r, mediaId: batch.mediaId }
      const result = await client.article({ ...expected, mediaId: batch.mediaId }, existing?.remote,
        { text: item.text, beforeSend: claim })
      ledger(s => s.append({ ...delivered, ...result }))
      if (result.state !== r.action) throw new Error('check')
      return done()
    }
    const old = ledger(s => s.latest(cmd.id))
    if (!old) throw new Error('missing')
    if (cmd.op === 'verify' && old.action !== 'exported') {
      if ((old.cover && !old.mediaId) || old.state === 'queued' || old.state === 'returned' || !Number.isSafeInteger(cmd.remote) || cmd.remote <= 0 || (old.remote && old.remote !== cmd.remote)) throw new Error('remote')
      const client = await connectWordPress(cmd.destination, 'draft')
      if (old.target !== targetOf(client)) throw new Error('target')
      const result = await client.article({ ...old, slug: slugOf(old) }, cmd.remote)
      ledger(s => s.append({ ...old, ...result }))
    } else if (cmd.op === 'record' && (old.action === 'exported' || (old.remote && cmd.state === 'returned'))
      && ['received', 'pending', 'publish', 'returned'].includes(cmd.state) && typeof cmd.feedback === 'string' && cmd.feedback.length <= 2000) {
      ledger(s => s.append({ ...old, state: cmd.state, feedback: cmd.feedback }))
    } else if (cmd.op === 'proposal' && old.state === 'returned' && cmd.text.trim() && cmd.text.length <= 4000) {
      ledger(s => s.append({ ...old, proposal: cmd.text }))
    } else throw new Error('invalid')
    return done()
  } finally { busy.delete(projectId) }
}

export function registerSubmissionController() {
  guardedHandle('sites:submit', async (event, scope: SubmissionScope, cmd: SubmissionCommand): Promise<SubmissionResult> => {
    try { return await execute(event.sender.id, scope, cmd) }
    catch (error) {
      const code = error instanceof Error ? error.message : ''
      return { ok: false, reason: code === 'changed' || code === 'cancel' || code === 'check' ? code : 'invalid' }
    }
  })
}
