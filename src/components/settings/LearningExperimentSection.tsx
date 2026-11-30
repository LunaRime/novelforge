import { useEffect, useId, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import type { LearningExperimentSettings, LearningExperimentUsage } from '../../shared/learning-experiments'
import { renderLog } from '../../services/render-logger'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Label } from '../ui/Label'
import { Switch } from '../ui/Switch'
import { toast } from '../ui/Toast'
import ExperienceLearningPanel from '../panels/ExperienceLearningPanel'

const switches = [
  ['localExperience', 'learningP4.local'],
  ['automaticExperienceActivation', 'learningP4.autoActivate'],
  ['paidExperience', 'learningP4.paidExperience'],
  ['paidStrategy', 'learningP4.paidStrategy'],
] as const

export default function LearningExperimentSection() {
  const { t } = useTranslation()
  const limitId = useId()
  const [settings, setSettings] = useState<LearningExperimentSettings>()
  const [savedSettings, setSavedSettings] = useState<LearningExperimentSettings>()
  const [usage, setUsage] = useState<LearningExperimentUsage>()
  const [limit, setLimit] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let mounted = true
    void ipc.invoke('learning-experiment:settings').then(current => {
      if (!mounted) return
      setSettings(current.settings)
      setSavedSettings(current.settings)
      setUsage(current.usage)
      setLimit(current.settings.dailyLimitUsdMicros === null ? '' : String(current.settings.dailyLimitUsdMicros / 1_000_000))
    }).catch(() => { if (mounted) setLoadFailed(true) })
    return () => { mounted = false }
  }, [])

  const limitMicros = limit.trim() ? Math.round(Number(limit) * 1_000_000) : null
  const validLimit = limitMicros === null || (Number.isSafeInteger(limitMicros) && Number(limit) >= 0)

  async function save() {
    if (!settings || saving || !validLimit) return
    setSaving(true)
    const started = Date.now()
    try {
      // 主进程会原子保存授权，额度和试验记录不经渲染端回写。
      const result = await ipc.invoke('learning-experiment:settings', { ...settings, dailyLimitUsdMicros: limitMicros }, savedSettings)
      setSettings(result.settings)
      setSavedSettings(result.settings)
      setUsage(result.usage)
      toast.success(t('settings.compactionSaved'))
      renderLog('info', 'Save:Settings', t('learningP4.saved').replace('{ms}', String(Date.now() - started)))
    } catch {
      toast.error(t('learningP4.saveFailed'))
      renderLog('error', 'Save:Settings', t('learningP4.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="nf-settings-panel space-y-3">
      <header className="nf-settings-resource-bar">
        <h4 className="text-sm font-semibold">{t('learningP4.title')}</h4>
      </header>
      <p className="text-xs text-[var(--color-text-muted)]">{t('learningP4.description')}</p>
      {loadFailed && <p role="alert" className="text-xs text-[var(--color-warning)]">{t('learningP4.loadFailed')}</p>}
      {switches.map(([key, label]) => (
        <div key={key} className="flex items-center justify-between gap-3">
          <span className="text-xs">{t(label)}</span>
          <Switch aria-label={t(label)} checked={settings?.[key] ?? false} disabled={!settings || saving}
            onCheckedChange={value => setSettings(previous => previous && { ...previous, [key]: value })} />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Label htmlFor={limitId} className="text-xs">{t('learningP4.limit')}</Label>
        <Input id={limitId} className="w-28" type="number" min={0} step={0.000001} value={limit}
          aria-invalid={!validLimit} disabled={!settings || saving} onChange={event => setLimit(event.target.value)} />
      </div>
      <p className="text-micro text-[var(--color-text-muted)]">{t('learningP4.limitHelp')}</p>
      {usage && (
        <div aria-live="polite" className="space-y-1 text-micro text-[var(--color-text-muted)]">
          <p>{t('learningP4.usage')
            .replace('{experience}', String(usage.experienceCalls))
            .replace('{strategy}', String(usage.strategyCalls))
            .replace('{amount}', String(usage.reservedOrSpentUsdMicros / 1_000_000))}</p>
          {usage.unpricedCalls > 0 && <p>{t('learningP4.unpriced').replace('{count}', String(usage.unpricedCalls))}</p>}
          {usage.inFlight && <p>{t('learningP4.running')}</p>}
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-2">
        <ExperienceLearningPanel scope="profile" disabled={saving} />
        <Button disabled={!settings || saving || !validLimit} onClick={() => void save()}>{t('action.save')}</Button>
      </div>
    </section>
  )
}
