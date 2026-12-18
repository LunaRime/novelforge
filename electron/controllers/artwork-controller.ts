import { dialog, nativeImage } from 'electron'
import { randomInt } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { locateExcerpt, type Anchor, type ArtCommand, type ArtJob, type ArtResult, type ArtScope, type Excerpt } from '../../src/shared/artwork'
import { cloudCredential, cloudModel } from '../../src/shared/artwork-cloud'
import { resolveCredential } from '../credentials/resolve'
import { fetchCloud, submitCloud } from '../services/artwork-bfl'
import { DraftRepository } from '../repositories/draft-repository'
import { guardedHandle } from '../security/ipc-guard'
import { fetchImage, models, submit } from '../services/artwork-comfy'
import { artHash, artworkStore, validatePng } from '../services/artwork-store'
import { artworkChapter, captureFileMemorySource } from '../services/memory-source-file'
import { captureSqliteMemorySource } from '../services/memory-source-sqlite'
import { getProjectDataDir } from '../utils/config-utils'
import { ZipWriter } from '../utils/zip-writer'
import { coverCommand } from './artwork-cover'
import { currentSiteProject } from './publication-sites-controller'

const pending = new Set<string>()

async function documentFor(sender: number, scope: ArtScope, locator: string, chapter: number) {
  if ('token' in scope) {
    const result = await artworkChapter(sender, scope.token, chapter)
    if (locator !== 'doc://chapter/' + result.id) throw new Error('invalid')
    return { branch: 'main', chapter, text: result.content }
  }
  currentSiteProject(scope)
  if (!/^(?:vela|doc):\/\/draft\/[1-9]\d*$/.test(locator)) throw new Error('invalid')
  const draft = DraftRepository.getFull(Number(locator.slice(locator.lastIndexOf('/') + 1)))
  if (!draft) throw new Error('invalid')
  return { branch: draft.branchId == null ? 'main' : String(draft.branchId), chapter: draft.chapterNumber, text: draft.content }
}

async function anchorFor(sender: number, scope: ArtScope, source: Excerpt): Promise<Anchor> {
  const { from, to, quote, before, after, locator, revision } = source
  if (!Number.isSafeInteger(source.chapter) || source.chapter < 0 || typeof locator !== 'string' || locator.length > 512
    || typeof quote !== 'string' || typeof before !== 'string' || typeof after !== 'string' || typeof source.dirty !== 'boolean'
    || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to - from !== quote.length
    || !quote.trim() || quote.length > 4000 || before.length > 24 || after.length > 24 || !/^[a-f0-9]{64}$/.test(revision)) throw new Error('invalid')
  const { branch, chapter, text } = await documentFor(sender, scope, locator, source.chapter)
  const dirty = source.dirty || artHash(text) !== revision
  if (!dirty && text.slice(from, to) !== quote) throw new Error('invalid')
  return { locator, chapter, branch, from, to, quote, before, after, revision, dirty, hash: artHash(quote) }
}

async function command(sender: number, scope: ArtScope, cmd: ArtCommand): Promise<ArtResult> {
  if ('token' in scope) {
    if (!scope.token) throw new Error('invalid')
  } else currentSiteProject(scope)
  const source = 'token' in scope ? captureFileMemorySource(sender, scope.token, true) : captureSqliteMemorySource(true)
  if (!source) throw new Error('invalid')
  const { projectId } = source.scope()
  const root = source.projectPath
  const db = artworkStore(root, getProjectDataDir(root), projectId)
  const key = 'id' in cmd ? projectId + '/' + cmd.id : ''
  let locked = false
  let cloudRequest = false
  const list = () => db.list().map(job => job.state === 'queued' && !pending.has(projectId + '/' + job.id)
    ? { ...job, state: 'check' as const } : job)
  try {
    if (cmd.op === 'cover') return { jobs: [], cover: await coverCommand(db.covers, cmd.command, () => source.scope()) }
    if (cmd.op === 'list') return { jobs: list() }
    if (cmd.op === 'models') return { jobs: [], models: await models() }
    if (!('id' in cmd)) throw new Error('invalid')
    const job = db.get(cmd.id)
    if (cmd.op === 'pause' && job?.remote && ['submitted', 'fetching'].includes(job.state)) {
      db.save({ ...job, state: 'paused' })
      return { jobs: list() }
    }
    if (pending.has(key)) return { jobs: list() }
    pending.add(key)
    locked = true
    if (cmd.op === 'create') {
      if (job) return { jobs: list() }
      if (typeof cmd.prompt !== 'string' || !cmd.prompt.trim() || cmd.prompt.length > 4000) throw new Error('invalid')
      const anchor = cmd.excerpt && await anchorFor(sender, scope, cmd.excerpt)
      cloudRequest = cmd.cloud !== undefined
      if (cloudRequest && (!cmd.cloud || cmd.model !== cloudModel)) throw new Error('invalid')
      const credential = cloudRequest ? resolveCredential(cloudCredential) : undefined
      if (cloudRequest && !credential) throw new Error('credential')
      const reference = cmd.cloud?.reference ? db.read(cmd.cloud.reference) : undefined
      if (!cloudRequest && !(await models()).includes(cmd.model)) throw new Error('model')
      source.scope()
      const item: ArtJob = { id: cmd.id, created: Date.now(), prompt: cmd.prompt, model: cmd.model,
        seed: randomInt(0x7fffffff), template: cloudRequest ? 'bfl-v1' : 'sd-v1', width: 512, height: 768, anchor, state: 'queued' }
      // 发请求前持久化操作号。未收到编号的任务只能手动核实，不自动重发。
      db.save(item, cmd.cloud)
      try {
        const receipt = credential ? await submitCloud(item, credential, reference) : { remote: await submit(item) }
        Object.assign(item, receipt)
      } catch {
        db.save({ ...item, state: 'check' })
        return { jobs: list() }
      }
      db.save({ ...item, state: 'submitted' })
    } else if (!job) throw new Error('invalid')
    else if (cmd.op === 'resume' && job.state === 'paused' && job.remote) db.save({ ...job, state: 'submitted' })
    else if (cmd.op === 'poll') {
      if (!['submitted', 'fetching'].includes(job.state)) return { jobs: list() }
      try {
        cloudRequest = job.template === 'bfl-v1'
        const fetching = () => {
          if (db.get(job.id)?.state !== 'paused') db.save({ ...job, state: 'fetching' })
        }
        const bytes = cloudRequest ? await fetchCloud(job, resolveCredential(cloudCredential) ?? '', fetching)
          : await fetchImage(job, fetching)
        if (bytes && db.get(job.id)?.state !== 'paused') {
          validatePng(bytes)
          const decoded = nativeImage.createFromBuffer(bytes)
          const size = decoded.getSize()
          if (decoded.isEmpty() || size.width !== 512 || size.height !== 768) throw new Error('failed')
          const image = db.store(decoded.toPNG())
          db.save({ ...job, state: 'saved', image })
        }
      } catch (error) {
        if (!(error instanceof Error && error.message === 'failed')) throw error
        if (db.get(job.id)?.state !== 'paused') db.save({ ...job, state: 'failed' })
      }
    } else if (!job.image || job.state !== 'saved') throw new Error('invalid')
    else if (cmd.op === 'image') {
      let position: number | null | undefined
      if (job.anchor) {
        try {
          const doc = await documentFor(sender, scope, job.anchor.locator, job.anchor.chapter)
          position = doc.branch === job.anchor.branch ? locateExcerpt(job.anchor, doc.text, artHash(doc.text)) : null
        } catch { position = null }
      }
      return { jobs: [], png: db.read(job.image).toString('base64'), position }
    } else if (cmd.op === 'adopt') {
      db.read(job.image)
      db.save({ ...job, adopted: true })
    } else if (cmd.op === 'bind' || cmd.op === 'detach') {
      const anchor = cmd.op === 'bind' ? await anchorFor(sender, scope, cmd.excerpt) : undefined
      db.save({ ...job, anchor })
    } else if (cmd.op === 'export' || cmd.op === 'chapter') {
      const single = cmd.op === 'export'
      const suffix = single ? '.png' : '.zip'
      const choice = await dialog.showSaveDialog({ defaultPath: 'Threadwren' + suffix })
      if (!choice.filePath || choice.canceled) throw new Error('cancel')
      if (!choice.filePath.toLowerCase().endsWith(suffix)) throw new Error('invalid')
      source.scope()
      if (single) await writeFile(choice.filePath, db.read(job.image), { flag: 'wx' })
      else {
        if (!job.anchor) throw new Error('invalid')
        const zip = new ZipWriter()
        let total = 0
        let count = 0
        for (const entry of list()) {
          if (!entry.adopted || !entry.image || entry.anchor?.chapter !== job.anchor.chapter || entry.anchor.branch !== job.anchor.branch) continue
          const bytes = db.read(entry.image)
          total += bytes.length
          if (total > 64_000_000) throw new Error('storage')
          zip.addFile(String(++count).padStart(3, '0') + '-' + entry.image + '.png', bytes)
        }
        if (!total) throw new Error('invalid')
        await zip.writeToFile(choice.filePath, true)
      }
    } else throw new Error('invalid')
    return { jobs: list() }
  } catch (error) {
    const reason = error instanceof Error ? error.message : ''
    if (reason === 'duplicate') return { jobs: list() }
    if (reason === 'budget' || reason === 'credential' || reason === 'expired') return { jobs: list(), error: reason }
    if (cloudRequest && (reason === 'cloud' || error instanceof SyntaxError)) return { jobs: list(), error: 'cloud' }
    return { jobs: list(), error: reason === 'size' || reason === 'model' || reason === 'cancel' || reason === 'invalid' ? reason
      : reason === 'storage' || (error instanceof Error && 'code' in error) ? 'storage' : 'local' }
  } finally {
    if (locked) pending.delete(key)
    db.close()
  }
}

export function registerArtworkController() {
  guardedHandle('artwork:command', async (event, scope: ArtScope, cmd: ArtCommand): Promise<ArtResult> => {
    try { return await command(event.sender.id, scope, cmd) }
    catch { return { jobs: [], error: 'storage' } }
  })
}
