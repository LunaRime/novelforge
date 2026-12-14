import { useEffect, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { MAX_PARALLEL_READ_TOOLS } from '../../services/agent/tool-scheduling'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { toast } from '../ui/Toast'
import { useSettingsDirty } from './settings-dirty'

const positive = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))

export default function AgentTurnSettings() {
  const { t } = useTranslation()
  const [form, setForm] = useState({ parallel: '', steps: '', auto: true })
  const [baseline, setBaseline] = useState<typeof form>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const dirty = !!baseline && (baseline.parallel !== form.parallel || baseline.steps !== form.steps || baseline.auto !== form.auto)
  const valid = positive(form.parallel) && (!form.steps || positive(form.steps))
  useSettingsDirty(dirty)

  useEffect(() => {
    let active = true
    void ipc.invoke('config:get').then(({ agentTurn }) => {
      if (!active) return
      const values = { parallel: String(agentTurn?.parallel ?? MAX_PARALLEL_READ_TOOLS),
        steps: String(agentTurn?.maxSteps ?? ''), auto: agentTurn?.autoContinue ?? true }
      setForm(values)
      setBaseline(values)
    }).catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [])

  async function save() {
    if (busy || !dirty || !valid) return
    setBusy(true)
    try {
      // 只提交本分区，非法输入不写盘，当前运行中的请求保留原有快照。
      const result = await ipc.invoke('config:set', { agentTurn: {
        parallel: Number(form.parallel), maxSteps: form.steps ? Number(form.steps) : undefined, autoContinue: form.auto,
      } })
      if (!result.success) throw new Error()
      setBaseline(form)
      setError(false)
      toast.success(t('save.success'))
    } catch { setError(true) }
    finally { setBusy(false) }
  }

  return <section className="nf-settings-panel">
    <fieldset disabled={!baseline || busy} className="grid max-w-xl gap-4">
      <p>{t('turn.settingsHint')}</p>
      <label>{t('turn.parallel')}<Input name="parallel" inputMode="numeric" value={form.parallel}
        onChange={e => setForm({ ...form, parallel: e.target.value })} /></label>
      <label>{t('turn.maxSteps')}<Input name="steps" inputMode="numeric" value={form.steps}
        onChange={e => setForm({ ...form, steps: e.target.value })} /></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={form.auto}
        onChange={e => setForm({ ...form, auto: e.target.checked })} />{t('turn.auto')}</label>
      {baseline && !valid && <p role="alert">{t('turn.invalid')}</p>}
      {error && <p role="alert">{t('turn.configError')}</p>}
      <Button variant="outline" disabled={!valid || !dirty || busy} onClick={() => void save()}>{t('action.save')}</Button>
    </fieldset>
  </section>
}
