import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../../../hooks/useTranslation'
import { ipc } from '../../../services/ipc-client'
import { renderLog } from '../../../services/render-logger'
import { pullRange, type Catalog, type PullCommand, type PullJob, type PullResult, type Shelf } from '../../../shared/publication-pull'
import type { SiteScope, Subscription } from '../../../shared/publication-sites'
import { useProjectStore } from '../../../stores/project-store'
import ImportNovelDialog from '../../dialogs/ImportNovelDialog'
import { Button } from '../../ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/Dialog'
import { Input } from '../../ui/Input'
import { toast } from '../../ui/Toast'
import { SourceForms, type SourceKind } from './SourceForms'
import { SourceShelf } from './SourceShelf'

function saveDuration() {
  const start = performance.now()
  return () => Math.round(performance.now() - start) + ' ms'
}

type Props = { scope: SiteScope; name: string; close: () => void }
const kinds = ['fanqie', 'yuewen', 'wordpress', 'atom'] as const

/** 每次 IPC 仅处理一页。关闭或暂停后不再发下一页，已提交的游标可在重新核对来源后续用。 */
export default function PublicationPull({ scope, name, close }: Props) {
  const { t } = useTranslation()
  const [kind, setKind] = useState<SourceKind>('fanqie')
  const [sites, setSites] = useState<Subscription[]>([])
  const [shelf, setShelf] = useState<Shelf>({ versions: [], jobs: [] })
  const [catalog, setCatalog] = useState<Catalog>()
  const [progress, setProgress] = useState<PullJob>()
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState('')
  const [chapters, setChapters] = useState<PullResult['chapters']>()
  const connection = useRef<string | undefined>(undefined)
  const stopped = useRef(false)
  const mounted = useRef(true)
  const { projectPath, writeToken } = scope
  const current = () => mounted.current && useProjectStore.getState().currentProject?.writeToken === writeToken

  useEffect(() => {
    mounted.current = true
    let live = true
    const target = { projectPath, writeToken }
    void Promise.all([ipc.invoke('sites:pull', target, { type: 'shelf' }), ipc.invoke('sites:monitor', target, { type: 'open' })])
      .then(([result, info]) => {
        if (!live) return
        if (!result.shelf) throw new Error('shelf')
        setShelf(result.shelf); setSites(info.sites ?? [])
      }).catch(() => { if (live) setMessage(t('pull.failed')) }).finally(() => { if (live) setBusy(false) })
    return () => {
      live = mounted.current = false
      stopped.current = true
      if (connection.current) void ipc.invoke('sites:pull', target, { type: 'logout', session: connection.current }).catch(() => {})
    }
  }, [projectPath, writeToken, t])

  function reset(next: SourceKind) {
    if (connection.current) void ipc.invoke('sites:pull', scope, { type: 'logout', session: connection.current }).catch(() => {})
    connection.current = undefined
    setCatalog(undefined); setKind(next); setMessage('')
  }

  async function call(cmd: PullCommand) {
    const result = await ipc.invoke('sites:pull', scope, cmd)
    if (!current()) throw new Error('stale')
    if (result.issue) {
      const issue = result.issue
      const reason = issue === 'unavailable' || issue === 'stale' || issue === 'failed' ? t(`pull.${issue}`) : t(`sites.${issue}`)
      throw new Error(reason + (result.retryAt ? ' · ' + new Date(result.retryAt).toLocaleString() : ''), { cause: 'site' })
    }
    if (result.session) connection.current = result.session
    if (result.catalog) setCatalog(result.catalog)
    if (result.shelf) setShelf(result.shelf)
    return result
  }

  async function run(cmd: PullCommand): Promise<PullResult | undefined> {
    if (busy) return
    stopped.current = false
    setBusy(true); setMessage('')
    const elapsed = saveDuration()
    try {
      let result = await call(cmd)
      while (result.catalog && result.catalog.page < result.catalog.pages && connection.current && !stopped.current) {
        result = await call({ type: 'catalog', session: connection.current })
      }
      while (result.job) {
        setProgress(result.job)
        if (stopped.current) { await call({ type: 'shelf' }); return }
        result = await call({ type: 'step', id: result.job.id, session: connection.current })
      }
      if (cmd.type === 'start' || cmd.type === 'step' || cmd.type === 'propose' || cmd.type === 'discard') {
        const notice = cmd.type === 'propose' ? t('tavern.created') : cmd.type === 'discard' ? t('pull.cancelled') : t('pull.saved')
        renderLog('info', 'Save:Publication', notice + ' ' + elapsed())
        toast.success(notice)
        if (cmd.type === 'start' || cmd.type === 'step') reset(kind)
      }
      return result
    } catch (error) {
      if (!current()) return
      const reason = error instanceof Error && error.cause === 'site' ? error.message : t('pull.failed')
      setMessage(reason); toast.error(reason)
      renderLog('error', 'Save:Publication', t('pull.failed'))
      if (cmd.type === 'start' || cmd.type === 'step') await call({ type: 'shelf' }).catch(() => {})
    } finally {
      if (current()) { setBusy(false); setProgress(undefined) }
    }
  }

  if (chapters) return <ImportNovelDialog open onClose={close} sourceChapters={chapters} />
  return <Dialog open onOpenChange={value => { if (!value) close() }}>
    <DialogContent preventOutsideClose className="max-h-[88vh] max-w-3xl overflow-auto [overflow-wrap:anywhere]">
      <DialogHeader>
        <DialogTitle className="pr-6">{t('pull.title')}</DialogTitle>
        <DialogDescription>{name} · {t('pull.hint')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-3 px-5 py-4 text-sm">
        {message && <p role="alert">{message}</p>}
        {busy && <div role="status" className="flex flex-wrap items-center gap-2">
          {t('status.loading')} {progress ? progress.cursor + '/' + progress.chapters.length : catalog && catalog.page + '/' + catalog.pages}
          {(progress || catalog) && <Button variant="outline" onClick={() => { stopped.current = true }}>{t('pull.pause')}</Button>}
        </div>}
        <fieldset className="min-w-0 space-y-4" disabled={busy}>
          <div className="flex flex-wrap gap-2">
            {kinds.map(item => <Button key={item} variant="outline" active={kind === item} aria-pressed={kind === item}
              onClick={() => reset(item)}>{t(`pull.${item}`)}</Button>)}
          </div>
          <div hidden={!!catalog}>
            <SourceForms key={kind} kind={kind} sites={sites} submit={cmd => void run(cmd)} />
          </div>
          {catalog && <>
            <Button variant="ghost" onClick={() => reset(kind)}>{t('pull.back')}</Button>
            {catalog.page < catalog.pages
              ? <Button onClick={() => void run({ type: 'catalog', session: connection.current! })}>{t('pull.resume')}</Button>
              : <Range catalog={catalog} shelf={shelf} start={ids => void run({ type: 'start', session: connection.current!, ids, approved: true })} />}
          </>}
          {!!shelf.jobs.length && <div className="space-y-2">
            <h3 className="font-semibold">{t('pull.tasks')}</h3>
            {shelf.jobs.map(job => <div key={job.id} className="flex flex-wrap items-center gap-2">
              {t(`pull.${job.book.binding.kind}`)} · {job.book.title} · {job.book.author} · {job.cursor}/{job.chapters.length}
              <Button disabled={catalog?.book.key !== job.book.key || catalog.page !== catalog.pages}
                onClick={() => void run({ type: 'step', session: connection.current, id: job.id })}>{t('pull.resume')}</Button>
              <Button className="h-auto whitespace-normal" variant="ghost" onClick={() => void run({ type: 'discard', id: job.id })}>{t('pull.discard')}</Button>
            </div>)}
          </div>}
          <SourceShelf shelf={shelf} run={run} close={close} startImport={setChapters} />
        </fieldset>
      </div>
    </DialogContent>
  </Dialog>
}

function Range({ catalog, shelf, start }: { catalog: Catalog; shelf: Shelf; start: (ids: string[]) => void }) {
  const { t } = useTranslation()
  const first = catalog.chapters[0]?.chapter ?? 1
  const last = catalog.chapters.at(-1)?.chapter ?? first
  const [from, setFrom] = useState(first)
  const [to, setTo] = useState(last)
  const [changes, setChanges] = useState(false)
  const [approved, setApproved] = useState(false)
  const selected = pullRange(catalog, shelf, from, to, changes)
  const ids = new Set(selected.map(entry => entry.id))
  const book = catalog.book
  return <div className="grid gap-3">
    <strong>{book.title} · {book.author} · {book.address} · #{book.work}</strong>
    <div className="grid grid-cols-2 gap-2">
      <label>{t('pull.start')}<Input type="number" min={1} value={from} onChange={e => {
        setFrom(Number(e.target.value)); setApproved(false)
      }} /></label>
      <label>{t('pull.end')}<Input type="number" min={1} value={to} onChange={e => {
        setTo(Number(e.target.value)); setApproved(false)
      }} /></label>
    </div>
    <Button variant="outline" onClick={() => { setFrom(first); setTo(last); setChanges(false); setApproved(false) }}>{t('pull.all')}</Button>
    <label><input type="checkbox" checked={changes} onChange={e => { setChanges(e.target.checked); setApproved(false) }} /> {t('pull.changes')}</label>
    <div className="max-h-52 overflow-auto">
      {catalog.chapters.map(entry => <button key={entry.id} type="button" disabled={!entry.available}
        className="block w-full cursor-pointer rounded px-2 py-1 text-left hover:bg-[var(--color-hover)] disabled:cursor-default"
        onClick={() => { setFrom(entry.chapter); setTo(entry.chapter); setChanges(false); setApproved(false) }}>
        {ids.has(entry.id) ? '✓ ' : ''}{t('chapter.label').replace('{n}', String(entry.chapter))} · {entry.title}
        {' · '}{t(entry.available ? 'pull.available' : 'pull.unavailable')}
      </button>)}
    </div>
    <label><input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} /> {t('pull.approve')}</label>
    <Button disabled={!approved || !selected.length} onClick={() => start([...ids])}>{t('pull.save')} · {selected.length}/{catalog.chapters.length}</Button>
  </div>
}
