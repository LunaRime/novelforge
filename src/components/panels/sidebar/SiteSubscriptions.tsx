import PublicationSubmit from '../../dialogs/PublicationSubmit'
import PublicationPull from './PublicationPull'
import { useEffect, useState } from 'react'
import { useTranslation } from '../../../hooks/useTranslation'
import { ipc } from '../../../services/ipc-client'
import { renderLog } from '../../../services/render-logger'
import type { SiteCommand, SiteIssue, SiteResult, SiteScope, SiteSnapshot, Subscription } from '../../../shared/publication-sites'
import { useProjectStore } from '../../../stores/project-store'
import { Button } from '../../ui/Button'
import { confirm } from '../../ui/Confirm'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/Dialog'
import { Input } from '../../ui/Input'
import { toast } from '../../ui/Toast'

export default function SiteSubscriptions({ projectPath }: { projectPath: string }) {
  const project = useProjectStore(s => s.currentProject)
  const [open, setOpen] = useState(false)
  const [pull, setPull] = useState(false)
  const { t } = useTranslation()
  if (project?.path !== projectPath || !project.writeToken) return null
  return <>
    <Button variant="ghost" onClick={() => setOpen(true)}>{t('sites.sites')}</Button>
    <Button className="h-auto max-w-full whitespace-normal" variant="ghost" onClick={() => setPull(true)}>{t('pull.title')}</Button>
    <PublicationSubmit key={'submit-' + project.writeToken} scope={{ projectPath, writeToken: project.writeToken }} />
    {pull && <PublicationPull key={project.writeToken} scope={{ projectPath, writeToken: project.writeToken }}
      name={project.name} close={() => setPull(false)} />}
    {open && <SiteDialog key={project.writeToken} scope={{ projectPath, writeToken: project.writeToken }}
      name={project.name} close={() => setOpen(false)} />}
  </>
}

function Source({ book, changed = [] }: { book: SiteSnapshot; changed?: string[] }) {
  const { t } = useTranslation()
  const recent = new Set(changed)
  return <>
    <h3 className="font-semibold">{book.title}{book.author && ' · ' + book.author}</h3>
    <p className="select-text text-xs">{book.address}</p>
    <p>{book.kind === 'atom' ? t('sites.atom') : t('sites.narou').replace('{n}', String(book.episodes))}</p>
    <details>
      <summary className="cursor-pointer">{book.kind === 'atom' ? t('sites.entries').replace('{n}', String(book.items.length)) : t('sites.details')}
        {changed.length > 0 && ' · ' + t('sites.updated') + ' × ' + changed.length}</summary>
      <ul className="max-h-52 space-y-2 overflow-auto">
        {book.items.map(item => <li key={item.id} className="select-text border-t border-[var(--color-border)] py-1">
          {recent.has(item.id) && <strong>{t('sites.updated')} · </strong>}
          {item.title} · {item.updated}
          {item.missing && <p>{t('sites.missing')}</p>}
          {/* 来源摘要只显示文本，既不插入 HTML，也不加载站点图片。 */}
          {item.summary && <p className="whitespace-pre-wrap">{item.summary}</p>}
          {item.link && <p className="text-xs text-[var(--color-text-secondary)]">{item.link}</p>}
        </li>)}
      </ul>
    </details>
  </>
}

function SiteDialog({ scope, name, close }: { scope: SiteScope; name: string; close: () => void }) {
  const { t, locale } = useTranslation()
  const [address, setAddress] = useState('')
  const [preview, setPreview] = useState<SiteResult['preview']>()
  const [sites, setSites] = useState<Subscription[]>([])
  const [manual, setManual] = useState<number>()
  const [busy, setBusy] = useState(true)
  const [issue, setIssue] = useState<SiteIssue | 'failed'>()
  const { projectPath, writeToken } = scope
  const date = (value: number) => new Date(value).toLocaleString(locale)

  useEffect(() => {
    let active = true
    void ipc.invoke('sites:monitor', { projectPath, writeToken }, { type: 'open' }).then(result => {
      if (active) { setSites(result.sites ?? []); setManual(result.manual) }
    }).catch(() => { if (active) setIssue('failed') }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [projectPath, writeToken])

  async function perform(cmd: SiteCommand) {
    if (busy) return
    if (cmd.type === 'remove' && !await confirm(t('sites.forget'), { danger: true })) return
    setBusy(true)
    setIssue(undefined)
    const start = performance.now()
    try {
      const result = await ipc.invoke('sites:monitor', scope, cmd)
      if (useProjectStore.getState().currentProject?.writeToken !== writeToken) return
      if (result.issue) { setIssue(result.issue); return }
      if (result.sites) setSites(result.sites)
      if (cmd.type === 'preview') { setPreview(result.preview); return }
      if (cmd.type === 'subscribe') { setAddress(''); setPreview(undefined) }
      if (cmd.type === 'refresh') {
        const error = result.sites?.find(row => row.id === cmd.id)?.issue
        if (error) { setIssue(error); return }
        toast.info(t(result.notices?.length ? 'sites.updated' : 'sites.checked'))
        return
      }
      renderLog('info', 'Save:Publication', t('sites.saved') + ' ' + Math.round(performance.now() - start) + ' ms')
      toast.success(t('sites.saved'))
    } catch {
      if (useProjectStore.getState().currentProject?.writeToken !== writeToken) return
      setIssue('failed')
      renderLog('error', 'Save:Publication', t('sites.failed'))
      toast.error(t('sites.failed'))
    } finally { setBusy(false) }
  }

  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent preventOutsideClose className="max-h-[85vh] max-w-xl overflow-y-auto [overflow-wrap:anywhere]">
      <DialogHeader>
        <DialogTitle className="pr-6">{t('sites.sites')} · {name}</DialogTitle>
        <DialogDescription>{t('sites.hint')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-4 px-6 py-4 text-sm">
        {manual !== undefined && <p className="text-xs text-[var(--color-text-secondary)]">{t('sites.manual').replace('{n}', String(manual))}</p>}
        <form className="grid gap-2" onSubmit={e => { e.preventDefault(); void perform({ type: 'preview', address }) }}>
          <label className="grid gap-2">{t('sites.address')}<Input maxLength={2048} autoComplete="off" disabled={busy} value={address}
            onChange={e => { setAddress(e.target.value); setPreview(undefined) }} /></label>
          <Button type="submit" disabled={busy || !address.trim()}>{t('sites.preview')}</Button>
        </form>
        {busy && <p role="status">{t('status.loading')}</p>}
        {issue && <p role="alert">{t(`sites.${issue}`)}</p>}
        {preview && <div className="grid gap-2">
          <Source book={preview.snapshot} />
          <Button disabled={busy} onClick={() => void perform({ type: 'subscribe', id: preview.id })}>{t('sites.follow')}</Button>
        </div>}
        {sites.map(site => <article key={site.id} className="grid min-w-0 gap-2 border-t border-[var(--color-border)] pt-3">
          <Source book={site} changed={site.changed} />
          <p className="text-xs">{t('sites.last')} · {date(site.last)}
            {!site.paused && ' · ' + t('sites.next') + ' · ' + date(site.next)}</p>
          {site.issue && <p>{t(`sites.${site.issue}`)}</p>}
          <div className="flex flex-wrap gap-2">
            {!site.paused && <Button variant="outline" disabled={busy} onClick={() => void perform({ type: 'refresh', id: site.id })}>{t('sites.refresh')}</Button>}
            <Button variant="outline" disabled={busy} onClick={() => void perform(site.paused
              ? { type: 'resume', id: site.id, address: site.address } : { type: 'pause', id: site.id })}>
              {t(site.paused ? 'sites.resume' : 'sites.pause')}</Button>
            <Button variant="ghost" disabled={busy} onClick={() => void perform({ type: 'remove', id: site.id })}>{t('sites.remove')}</Button>
          </div>
        </article>)}
      </div>
    </DialogContent>
  </Dialog>
}
