import { useState } from 'react'
import { useTranslation } from '../../../hooks/useTranslation'
import { ipc } from '../../../services/ipc-client'
import type { DomesticSite, Manuscript, PublicationStatus, PullCommand } from '../../../shared/publication-pull'
import type { Subscription } from '../../../shared/publication-sites'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { Textarea } from '../../ui/Textarea'
import { toast } from '../../ui/Toast'

type Props = { submit: (cmd: PullCommand) => void }
export type SourceKind = DomesticSite | 'atom' | 'wordpress'

export function SourceForms({ kind, sites, submit }: Props & { kind: SourceKind; sites: Subscription[] }) {
  const { t } = useTranslation()
  if (kind === 'atom') return <div className="grid gap-2">
    <p>{t('pull.atomHint')}</p>
    {sites.filter(site => site.kind === 'atom').map(site =>
      <Button key={site.id} variant="outline" disabled={site.paused} className="h-auto whitespace-normal"
        onClick={() => submit({ type: 'atom', id: site.id })}>{site.title} · {site.address}</Button>)}
  </div>
  if (kind === 'wordpress') return <form className="grid gap-2" onSubmit={e => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const password = e.currentTarget.elements.namedItem('password') as HTMLInputElement
    password.value = ''
    submit({ type: 'login', address: String(form.get('address')), username: String(form.get('username')),
      category: Number(form.get('category')), password: String(form.get('password')) })
  }}>
    <p>{t('pull.wp')}</p>
    <label>{t('pull.address')}<Input name="address" required type="url" placeholder="https://" /></label>
    <label>{t('pull.category')}<Input name="category" required type="number" min={1} /></label>
    <label>{t('pull.username')}<Input name="username" required autoComplete="off" /></label>
    <label>{t('pull.password')}<Input name="password" required type="password" autoComplete="off" /></label>
    <Button type="submit">{t('pull.catalog')}</Button>
  </form>
  return <DomesticForm key={kind} site={kind} submit={submit} />
}

function DomesticForm({ site, submit }: Props & { site: DomesticSite }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<PublicationStatus>('draft')
  const [files, setFiles] = useState<Manuscript[]>([])
  const [loading, setLoading] = useState(false)
  async function select() {
    setLoading(true)
    try {
      const paths = await ipc.invoke('dialog:select-novel-files')
      if (!paths?.length) return
      const result = await ipc.invoke('import:split-chapters', paths)
      if (!result.success || !result.chapters.length) throw new Error('split')
      setFiles(result.chapters)
    } catch { toast.error(t('import.chapterSplitFailed')) }
    finally { setLoading(false) }
  }
  return <form className="grid gap-3" onSubmit={e => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const start = Number(data.get('number'))
    const chapters = files.length ? files.map((row, index) => ({ ...row, number: start + index })) :
      [{ number: start, title: String(data.get('chapterTitle')), content: String(data.get('body')) }]
    submit({ type: 'manual', site, status, chapters, work: String(data.get('work')),
      title: String(data.get('title')), author: String(data.get('author')) })
  }}>
    <p>{t('pull.manual')}</p>
    <Button type="button" variant="outline" onClick={() => submit({ type: 'official', site })}>{t('pull.official')}</Button>
    <label>{t('pull.work')}<Input name="work" required maxLength={200} /></label>
    <div className="grid grid-cols-2 gap-2">
      <label>{t('pull.book')}<Input name="title" required maxLength={256} /></label>
      <label>{t('pull.author')}<Input name="author" required maxLength={128} /></label>
    </div>
    <div className="flex flex-wrap items-center gap-1">
      {t('pull.status')}
      {(['draft', 'review', 'published', 'returned'] as const).map(item =>
        <Button type="button" key={item} active={item === status} aria-pressed={item === status}
          variant="outline" onClick={() => setStatus(item)}>{t(`pull.${item}`)}</Button>)}
    </div>
    <label>{t('pull.number')}<Input name="number" type="number" min={1} required defaultValue={1} /></label>
    <Button type="button" variant="outline" disabled={loading} onClick={() => void select()}>{t('pull.files')}</Button>
    {files.length ? <Button type="button" variant="ghost" onClick={() => setFiles([])}>
      {files.length} · {t('pull.paste')}</Button> : <>
      <label>{t('pub.externalTitle')}<Input name="chapterTitle" maxLength={512} /></label>
      <label>{t('pull.paste')}<Textarea name="body" required rows={4} maxLength={1000000} /></label>
    </>}
    <Button type="submit" disabled={loading}>{t('pull.catalog')}</Button>
  </form>
}
