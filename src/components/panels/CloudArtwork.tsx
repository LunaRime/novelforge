import { useEffect, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import type { ArtJob } from '../../shared/artwork'
import { cloudCredential, cloudSpend, creditEstimate, type CloudRequest } from '../../shared/artwork-cloud'
import type { CredentialInfo } from '../../shared/ipc-channels'
import { Button } from '../ui/Button'
import { confirm } from '../ui/Confirm'
import { Input } from '../ui/Input'
import { toast } from '../ui/Toast'

type Props = { jobs: ArtJob[]; cloud: CloudRequest; change: (next: CloudRequest) => void }

export default function CloudArtwork({ jobs, cloud, change }: Props) {
  const { t } = useTranslation()
  const [credential, setCredential] = useState<CredentialInfo>()
  const totals = cloudSpend(jobs)
  useEffect(() => {
    void ipc.invoke('credential:describe', [cloudCredential]).then(info => setCredential(info[cloudCredential]))
      .catch(() => toast.error(t('art.credential')))
  }, [t])

  async function update(value?: string) {
    if (value === undefined && !await confirm(t('flux.remove'))) return
    try {
      const result = value === undefined ? await ipc.invoke('credential:unset', cloudCredential)
        : await ipc.invoke('credential:set', cloudCredential, value)
      if (!result.success) throw new Error('credential')
      const info = await ipc.invoke('credential:describe', [cloudCredential])
      setCredential(info[cloudCredential])
      toast.success(t('flux.updated'))
    } catch { toast.error(t('art.credential')) }
  }
  return <div className="grid min-w-0 gap-2 rounded border border-[var(--color-border)] p-3">
    <p>{t('flux.notice')}</p>
    <details>
      <summary>{cloudCredential} · {t(credential?.configured ? 'flux.configured' : 'flux.missing')}</summary>
      {credential?.writable && <form className="flex flex-wrap gap-2 py-2" onSubmit={event => {
        event.preventDefault()
        const field = event.currentTarget.elements.namedItem('key') as HTMLInputElement
        const value = field.value.trim()
        field.value = ''
        if (value) void update(value)
      }}>
        <Input type="password" required autoComplete="off" name="key" aria-label={cloudCredential} />
        <Button type="submit" variant="outline">{t('flux.save')}</Button>
        {credential.configured && <Button type="button" variant="ghost" onClick={() => void update()}>{t('flux.forget')}</Button>}
      </form>}
    </details>
    <p>{t('flux.stats')} · {totals.count} / {totals.adopted} · {totals.used} {t('flux.credits')}
      {totals.average !== undefined && ' · ' + t('flux.average') + ' ' + totals.average.toFixed(2)}</p>
    <label>{t('flux.limit')}<Input name="budget" type="number" min={1} max={100000} value={cloud.limit}
      onChange={e => change({ ...cloud, limit: Number(e.target.value) })} /></label>
    {totals.used + creditEstimate > cloud.limit && <p role="alert">{t('art.budget')}</p>}
    <label>{t('flux.reference')}
      <select name="reference" className="block w-full min-w-0 rounded border bg-[var(--color-editor-bg)] p-2" value={cloud.reference ?? ''}
        onChange={e => change({ ...cloud, reference: e.target.value || undefined })}>
        <option value="">{t('flux.none')}</option>
        {jobs.filter(j => j.image).map(j => <option key={j.id} value={j.image}>{j.id.slice(0, 8)} · {j.prompt.slice(0, 60)}</option>)}
      </select>
    </label>
  </div>
}
