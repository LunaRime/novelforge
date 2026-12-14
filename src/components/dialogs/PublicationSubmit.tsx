import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { renderLog } from '../../services/render-logger'
import type { Destination, Receipt, SubmissionCommand, SubmissionPreview, SubmissionScope, WPAction } from '../../shared/publication-submit'
import { Button } from '../ui/Button'
import { confirm } from '../ui/Confirm'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/Dialog'
import { Input } from '../ui/Input'
import { Textarea } from '../ui/Textarea'
import { toast } from '../ui/Toast'

type Props = { scope: SubmissionScope; disabled?: boolean }
const actions = ['draft', 'pending', 'publish'] as const
const platforms = ['fanqie', 'yuewen', 'wordpress'] as const
const clock = () => performance.now()

export default function PublicationSubmit({ scope, disabled }: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return <>
    <Button disabled={disabled} variant="ghost" className="h-auto max-w-full whitespace-normal" onClick={() => setOpen(true)}>{t('submit.title')}</Button>
    {open && <SubmissionDialog scope={scope} close={() => setOpen(false)} />}
  </>
}

function SubmissionDialog({ scope, close }: Props & { close: () => void }) {
  const { t } = useTranslation()
  const [site, setSite] = useState<Destination['site']>('fanqie')
  const [coverId, setCoverId] = useState<string>()
  const [preview, setPreview] = useState<SubmissionPreview>()
  const [history, setHistory] = useState<Receipt[]>([])
  const [busy, setBusy] = useState(true)
  const [verify, setVerify] = useState<Receipt>()
  const [message, setMessage] = useState('')
  const stop = useRef(false)
  const session = useRef<string | undefined>(undefined)
  const initial = useRef(scope)
  const latest = new Map<string, Receipt>()
  for (const entry of history) if (!latest.has(entry.id)) latest.set(entry.id, entry)
  useEffect(() => {
    const current = initial.current
    let active = true
    stop.current = false
    void ipc.invoke('artwork:command', current, { op: 'cover', command: { action: 'list' } }).then(result => {
      if (active) setCoverId(result.cover?.current)
    }).catch(() => { if (active) setCoverId(undefined) })
    void ipc.invoke('sites:submit', current, { op: 'history' }).then(result => {
      if (active && result.ok) setHistory(result.history)
      else if (active) setMessage(t('submit.invalid'))
    }).catch(() => { if (active) setMessage(t('submit.invalid')) }).finally(() => { if (active) setBusy(false) })
    return () => {
      active = false
      stop.current = true
      if (session.current) void ipc.invoke('sites:submit', current, { op: 'forget', token: session.current }).catch(() => undefined)
    }
  }, [t])
  function reset() {
    if (session.current) void ipc.invoke('sites:submit', scope, { op: 'forget', token: session.current }).catch(() => undefined)
    session.current = undefined
    setPreview(undefined)
    setVerify(undefined)
  }
  async function run(commands: SubmissionCommand[]) {
    setBusy(true)
    setMessage('')
    stop.current = false
    const start = clock()
    try {
      for (const cmd of commands) {
        if (stop.current) return
        const result = await ipc.invoke('sites:submit', scope, cmd)
        if (!result.ok) {
          if (result.reason === 'cancel') return
          setMessage(t(`submit.${result.reason}`))
          throw new Error('submission')
        }
        setHistory(result.history)
        if (result.preview) {
          session.current = result.preview.token
          setPreview(result.preview)
          return
        }
      }
      if (commands[0].op === 'official') return
      reset()
      toast.success(t('submit.saved'))
      renderLog('info', 'Save:Publication', t('submit.saved') + ' ' + Math.round(clock() - start) + ' ms')
    } catch {
      toast.error(t('submit.invalid'))
      renderLog('error', 'Save:Publication', t('submit.invalid'))
      const result = await ipc.invoke('sites:submit', scope, { op: 'history' }).catch(() => undefined)
      if (result?.ok) setHistory(result.history)
    } finally { setBusy(false) }
  }
  async function send(batch: SubmissionPreview) {
    const first = batch.items[0].receipt
    const retry = batch.items.filter(i => latest.get(i.receipt.id)?.state === 'check')
    if (retry.length && !await confirm(t('submit.retry') + ' ' + retry.map(i => i.receipt.chapter).join(', '), { danger: true })) return
    if (!await confirm(t('submit.confirm') + ' ' + t(`submit.${first.action}`) + ' · ' + first.target + ' · ' + (first.coverVersion ? t('flux.attach') + ' ' + first.coverVersion.slice(0, 8) + ' · ' : '') +
      batch.items.map(i => i.receipt.chapter).join(', '), { danger: first.action === 'publish' })) return
    // 逐章等待主进程回执，关闭窗口或暂停后不派发下一章。
    await run((first.action === 'exported' ? batch.items.slice(0, 1) : batch.items).map(({ receipt }) =>
      ({ op: 'send', token: batch.token, id: receipt.id, retry: latest.get(receipt.id)?.state === 'check' })))
  }
  return <Dialog open onOpenChange={value => { if (!value) close() }}>
    <DialogContent preventOutsideClose className="max-h-[88vh] max-w-3xl overflow-auto [overflow-wrap:anywhere]">
      <DialogHeader><DialogTitle>{t('submit.title')}</DialogTitle><DialogDescription>{t('submit.hint')}</DialogDescription></DialogHeader>
      {message && <p role="alert">{message}</p>}
      <fieldset disabled={busy} className="grid min-w-0 gap-3 text-sm">
        <div hidden={!!preview}>
          <div className="flex flex-wrap gap-2">{platforms.map(kind => <Button key={kind} active={site === kind} variant="outline"
            aria-pressed={site === kind} onClick={() => { reset(); setSite(kind) }}>{t(`pull.${kind}`)}</Button>)}</div>
          <form key={site} className="mt-3 grid gap-2" onSubmit={event => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const value = (key: string) => String(data.get(key) ?? '')
            const coverVersion = value('cover') === 'current' ? coverId : undefined
            const chapters = value('chapters').trim().split(/[，,\s]+/).map(Number)
            if (site !== 'wordpress') {
              void run([{ op: 'preview', chapters, destination: { site, book: value('book'), account: value('account'), cover: value('cover') === 'file', coverVersion } }])
              return
            }
            const destination = { site, coverVersion, address: value('address'), username: value('username'), password: value('password'),
              category: Number(value('category')), action: value('action') as WPAction }
            const password = event.currentTarget.elements.namedItem('password') as HTMLInputElement
            password.value = ''
            void run([verify ? { op: 'verify', id: verify.id, remote: Number(value('remote')), destination }
              : { op: 'preview', chapters, destination }])
          }}>
            {site === 'wordpress' ? <>
              <label>{t('pull.address')}<Input name="address" required type="url" placeholder="https://" /></label>
              <label>{t('pull.category')}<Input name="category" required type="number" min={1} /></label>
              <label>{t('pull.username')}<Input name="username" required autoComplete="off" /></label>
              <label>{t('pull.password')}<Input name="password" required type="password" autoComplete="off" /></label>
              {verify ? <label>{verify.title} · {t('submit.remote')}<Input name="remote" type="number" required min={1} defaultValue={verify.remote} /></label>
                : <select name="action" aria-label={t('submit.confirm')} className="rounded border bg-[var(--color-editor-bg)] p-2">
                  {actions.map(a => <option key={a} value={a}>{t(`submit.${a}`)}</option>)}</select>}
            </> : <>
              <p>{t('submit.manual')}</p>
              <label>{t('pull.author')}<Input name="account" required maxLength={120} /></label>
              <label>{t('pull.work')}<Input name="book" required maxLength={120} /></label>
              <Button type="button" variant="outline" onClick={() => void run([{ op: 'official', site }])}>{t('pull.official')}</Button>
            </>}
            {!verify && <label>{t('flux.attach')}
              <select name="cover" className="block w-full rounded border bg-[var(--color-editor-bg)] p-2">
                <option value="">{t('flux.none')}</option>
                {coverId && <option value="current">{t('cover.current')} · {coverId.slice(0, 8)}</option>}
                {site !== 'wordpress' && <option value="file">{t('submit.cover')}</option>}
              </select>
            </label>}
            {!verify && <label>{t('submit.order')}<Input name="chapters" required placeholder="1, 2, 3" /></label>}
            <Button type="submit">{t(verify ? 'submit.verify' : 'submit.preview')}</Button>
            {verify && <Button type="button" variant="ghost" onClick={reset}>{t('pull.back')}</Button>}
          </form>
        </div>
        {preview && <>
          <p>{preview.items[0].receipt.target} · {t(`submit.${preview.items[0].receipt.action}`)}</p>
          {preview.cover && <figure>
            <img className="max-h-40" alt={t('flux.attach')} src={'data:image/' + preview.items[0].receipt.coverFormat + ';base64,' + preview.cover} />
            <figcaption>{preview.items[0].receipt.coverVersion} · SHA-256 {preview.items[0].receipt.cover}</figcaption>
            {site === 'wordpress' && <p>{t('flux.public')}</p>}
          </figure>}
          {preview.items.map(({ receipt: r, text }, i) => <details key={r.id} open={i === 0}>
            <summary>{r.chapter} · {r.title} · {t(`submit.${(latest.get(r.id)?.state ?? r.action)}`)}</summary>
            <p>SHA-256 · {r.hash}</p>
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap p-2">{text}</pre>
          </details>)}
          <Button onClick={() => void send(preview)}>{t('submit.confirm')} · {t(`submit.${preview.items[0].receipt.action}`)}</Button>
          <Button variant="ghost" onClick={reset}>{t('pull.back')}</Button>
        </>}
      </fieldset>
      {busy && preview && <Button variant="outline" onClick={() => { stop.current = true }}>{t('submit.pause')}</Button>}
      <h3>{t('submit.history')}</h3>
      {history.map((r, i) => <details key={r.id + '-' + i} className="text-sm">
        <summary>{r.chapter} · {r.title} · {t(`submit.${(r.state === 'publish' ? 'published' : r.state === 'exported' ? 'packed' : r.state)}`)} · {new Date(r.at).toLocaleString()}</summary>
        <p>{r.target} · {r.remote} · {r.revision}</p><p>SHA-256 · {r.hash}</p>
        {r.cover && <p>{t('flux.attach')} · {r.coverVersion} · SHA-256 {r.cover} {r.mediaId && ' · #' + r.mediaId}</p>}
        <p>{r.feedback}</p><p>{r.proposal}</p>
        {latest.get(r.id) === r && !preview && <fieldset disabled={busy} className="grid gap-2">
          {r.action !== 'exported' && r.state !== 'queued' && r.state !== 'returned' && <Button variant="outline" onClick={() => { setSite('wordpress'); setVerify(r) }}>{t('submit.verify')}</Button>}
          {(r.action === 'exported' || r.remote) && <form className="grid gap-2" onSubmit={e => {
            e.preventDefault()
            const data = new FormData(e.currentTarget)
            const text = String(data.get('note') ?? '')
            void run([r.state === 'returned' ? { op: 'proposal', id: r.id, text }
              : { op: 'record', id: r.id, feedback: text, state: data.get('state') as 'received' | 'pending' | 'publish' | 'returned' }])
          }}>
            {r.state !== 'returned' && <select name="state" aria-label={t('submit.record')} className="bg-[var(--color-editor-bg)]">
              {(r.action === 'exported' ? ['received', 'pending', 'publish', 'returned'] as const : ['returned'] as const).map(s =>
                <option key={s} value={s}>{t(`submit.${s}`)}</option>)}</select>}
            <Textarea name="note" placeholder={t('submit.note')} defaultValue={r.proposal ?? r.feedback} maxLength={2000} required={r.state === 'returned'} />
            <Button type="submit" variant="outline">{t(r.state === 'returned' ? 'submit.proposal' : 'submit.record')}</Button>
          </form>}
        </fieldset>}
      </details>)}
    </DialogContent>
  </Dialog>
}
