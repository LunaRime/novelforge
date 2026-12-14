import CloudArtwork from './CloudArtwork'
import { cloudModel, cloudSpend, creditEstimate, type CloudRequest } from '../../shared/artwork-cloud'
import CoverEditor from './CoverEditor'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { renderLog } from '../../services/render-logger'
import type { ArtCommand, ArtJob, ArtResult, ArtScope, Excerpt } from '../../shared/artwork'
import { globalEventBus } from '../../shared/event-bus'
import { useProjectStore } from '../../stores/project-store'
import { Button } from '../ui/Button'
import { confirm } from '../ui/Confirm'
import { Textarea } from '../ui/Textarea'
import { toast } from '../ui/Toast'

type Props = { scope: ArtScope; excerpt?: Excerpt; back: () => void; onCoverDirty?: (dirty: boolean) => void }
const clock = () => performance.now()

/** 画册在工作区中央切换，稿纸保持挂载，避免重建 CodeMirror 历史。 */
export function ArtworkWorkspace({ children }: { children: React.ReactNode }) {
  const project = useProjectStore(s => s.currentProject)
  const [request, setRequest] = useState<{ token: string; excerpt?: Excerpt }>()
  useEffect(() => globalEventBus.on('OPEN_ARTWORK', next => {
    if (next.token === useProjectStore.getState().currentProject?.writeToken) setRequest(next)
  }), [])
  const active = project?.writeToken && request?.token === project.writeToken ? request : undefined
  return <>
    <div className="h-full" hidden={!!active}>{children}</div>
    {active && project && <ArtworkStudio key={active.token} scope={{ projectPath: project.path, writeToken: active.token }}
      excerpt={active.excerpt} back={() => setRequest(undefined)} />}
  </>
}

export default function ArtworkStudio({ scope, excerpt, back, onCoverDirty }: Props) {
  const { t } = useTranslation()
  const [coverOpen, setCoverOpen] = useState(false)
  const [coverDirty, setCoverDirty] = useState(false)
  const [jobs, setJobs] = useState<ArtJob[]>([])
  const [models, setModels] = useState<string[]>([])
  const [cloud, setCloud] = useState<CloudRequest>()
  const [reference, setReference] = useState<{ hash: string; png: string }>()
  const [model, setModel] = useState('')
  const [prompt, setPrompt] = useState(excerpt?.quote ?? '')
  const [watch, setWatch] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<ArtResult['error']>()
  const [view, setView] = useState<{ id: string; png: string; position?: number | null }[]>([])
  const initial = useRef(scope)
  const lock = useRef(false)
  useEffect(() => {
    let active = true
    void ipc.invoke('artwork:command', initial.current, { op: 'list' }).then(result => {
      if (active) { setJobs(result.jobs); setIssue(result.error) }
    }).catch(() => { if (active) setIssue('storage') })
    return () => { active = false }
  }, [])

  // 只跟踪此窗口本次明确提交或恢复的任务。重新打开画册不会主动访问服务。
  const tick = useEffectEvent((id: string) => { void run({ op: 'poll', id }) })
  useEffect(() => {
    if (busy || !watch || issue) return
    const timer = window.setTimeout(() => tick(watch), 5000)
    return () => window.clearTimeout(timer)
  }, [busy, watch, issue])

  async function run(cmd: ArtCommand) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setIssue(undefined)
    const start = clock()
    try {
      const result = await ipc.invoke('artwork:command', scope, cmd)
      if (result.error) {
        if (result.error !== 'cancel') {
          setIssue(result.error)
          renderLog('error', 'Save:Artwork', t(`art.${result.error}`))
        }
        return
      }
      if (cmd.op === 'models') {
        setModels(result.models ?? [])
        setModel(result.models?.[0] ?? '')
        if (!result.models?.length) setIssue('model')
      } else if (cmd.op === 'image') {
        const png = result.png
        if (png) setView(old => [...old.filter(v => v.id !== cmd.id).slice(-1), { id: cmd.id, png, position: result.position }])
      } else {
        setJobs(result.jobs)
        if (cmd.op === 'create' || cmd.op === 'resume' || cmd.op === 'poll' || cmd.op === 'pause') {
          const job = result.jobs.find(entry => entry.id === cmd.id)
          setWatch(job && (job.state === 'submitted' || job.state === 'fetching') ? job.id : undefined)
        }
        if (cmd.op === 'bind' || cmd.op === 'detach') setView(old => old.filter(v => v.id !== cmd.id))
        if (cmd.op !== 'poll') {
          toast.success(t('art.done'))
          renderLog('info', 'Save:Artwork', t('art.done') + ' ' + Math.round(clock() - start) + ' ms')
        }
      }
    } catch { setIssue('storage') }
    finally { lock.current = false; setBusy(false) }
  }

  async function returnToPaper() {
    if (!coverDirty || await confirm(t('cover.discard'))) back()
  }
  async function chooseCloud(next: CloudRequest) {
    setCloud(next)
    if (!next.reference || next.reference === reference?.hash) return
    const job = jobs.find(j => j.image === next.reference)
    if (!job) return
    try {
      const result = await ipc.invoke('artwork:command', scope, { op: 'image', id: job.id })
      if (!result.png) throw new Error('storage')
      setReference({ hash: next.reference, png: result.png })
    } catch { setIssue('storage') }
  }

  async function create() {
    if (cloud) {
      const message = [t('flux.confirm'), t('flux.limit') + ' ' + cloud.limit,
        t('flux.reference') + ' ' + (cloud.reference ?? t('flux.none')), prompt].join('\n')
      if (!await confirm(message, { danger: true })) return
      await run({ op: 'create', id: crypto.randomUUID(), prompt, model: cloudModel, cloud, excerpt })
      return
    }
    if (!await confirm(t('art.confirm') + '\n' + model + ' · 512 × 768\n' + prompt)) return
    await run({ op: 'create', id: crypto.randomUUID(), prompt, model, excerpt })
  }
  return <section className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--color-panel)] [&_button]:h-auto [&_button]:min-h-8 [&_button]:max-w-full [&_button]:whitespace-normal" aria-label={t('art.title')}>
    <div className="flex shrink-0 flex-wrap gap-1 border-b border-[var(--color-border)] p-2" role="tablist">
      <Button type="button" role="tab" aria-selected={false} variant="ghost" onClick={() => void returnToPaper()}>{t('art.back')}</Button>
      <Button type="button" role="tab" aria-selected={!coverOpen} active={!coverOpen} variant="ghost" onClick={() => setCoverOpen(false)}>{t('art.title')}</Button>
      <Button type="button" role="tab" aria-selected={coverOpen} active={coverOpen} variant="ghost" onClick={() => setCoverOpen(true)}>{t('cover.tab')}</Button>
    </div>
    <div hidden={!coverOpen} role="tabpanel" className="@container min-h-0 overflow-auto p-4 text-sm [overflow-wrap:anywhere]">
      <CoverEditor scope={scope} jobs={jobs} onDirty={dirty => { setCoverDirty(dirty); onCoverDirty?.(dirty) }} />
    </div>
    <div hidden={coverOpen} role="tabpanel" className="min-h-0 overflow-auto p-4 text-sm [overflow-wrap:anywhere]">
      <div className="mx-auto grid max-w-4xl grid-cols-1 gap-4">
        {excerpt && <blockquote className="max-h-32 overflow-auto border-l-2 border-[var(--color-border)] pl-3">
          <strong>{t(excerpt.dirty ? 'art.snapshot' : 'art.source')} · {excerpt.chapter}</strong>
          <p className="whitespace-pre-wrap">{excerpt.quote}</p>
        </blockquote>}
        <fieldset disabled={busy} className="grid min-w-0 gap-2">
          <label>{t('art.prompt')}<Textarea rows={4} value={prompt} maxLength={4000} onChange={e => setPrompt(e.target.value)} /></label>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" active={!cloud} onClick={() => setCloud(undefined)}>ComfyUI</Button>
            <Button type="button" variant="outline" active={!!cloud} onClick={() => setCloud(cloud ?? { limit: creditEstimate })}>FLUX1.1 [pro]</Button>
          </div>
          {cloud ? <CloudArtwork jobs={jobs} cloud={cloud} change={next => void chooseCloud(next)} />
            : <p className="text-[var(--color-text-muted)]">{t('art.hint')}</p>}
          {cloud?.reference && cloud.reference === reference?.hash &&
            <img className="max-h-48" src={'data:image/png;base64,' + reference.png} alt={t('flux.reference')} />}
          {(excerpt?.quote.length ?? 0) > 4000 && <p role="alert">{t('art.long')}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={prompt.includes(t('cover.brief'))}
              onClick={() => setPrompt([prompt, t('cover.brief')].filter(Boolean).join('\n'))}>{t('cover.template')}</Button>
            {!cloud && <Button type="button" variant="outline" onClick={() => void run({ op: 'models' })}>{t('art.models')}</Button>}
            {!cloud && models.length > 0 && <select aria-label={t('art.models')} className="min-w-0 max-w-full rounded border bg-[var(--color-editor-bg)] p-2"
              value={model} onChange={e => setModel(e.target.value)}>
              {models.map(m => <option key={m}>{m}</option>)}
            </select>}
            <Button type="button" disabled={(cloud ? cloud.limit < cloudSpend(jobs).used + creditEstimate ||
              (!!cloud.reference && cloud.reference !== reference?.hash) : !model) || !prompt.trim() || prompt.length > 4000 || (excerpt?.quote.length ?? 0) > 4000}
              onClick={() => void create()}>{t('art.create')}</Button>
          </div>
        </fieldset>
        {issue && <p role="alert">{t(`art.${issue}`)}</p>}
        {view.length > 0 && <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
          {view.map(v => <figure key={v.id}>
            <img className="mx-auto max-h-[55vh] max-w-full object-contain" src={'data:image/png;base64,' + v.png} alt={jobs.find(j => j.id === v.id)?.prompt} />
            <figcaption>{v.id.slice(0, 8)} · {v.position === null ? t('art.stale') : v.position !== undefined ? t('art.offset') + ' ' + v.position : ''}</figcaption>
          </figure>)}
        </div>}
        <h3 className="font-medium">{t('art.history')} · {jobs.length}</h3>
        {jobs.map(job => <fieldset disabled={busy} key={job.id} className="grid min-w-0 gap-2 border-t border-[var(--color-border)] pt-3">
          <strong>{t(`art.${job.state}`)} {job.adopted && t('art.adopted')} · {job.id.slice(0, 8)}</strong>
          <p>{job.prompt}</p>
          {job.cloud && <p>{t(job.cloud.cost === undefined ? 'flux.estimate' : 'flux.cost')} · {job.cloud.cost ?? job.cloud.estimated} {t('flux.credits')}</p>}
          <details><summary>{job.model} · {job.width} × {job.height} · {new Date(job.created).toLocaleString()}</summary>
            <p>{job.template} · {job.seed} · {job.remote}</p>
            {job.anchor && <p>{t(job.anchor.dirty ? 'art.snapshot' : 'art.source')} · {job.anchor.chapter} · {job.anchor.quote}</p>}
          </details>
          <div className="flex flex-wrap gap-2">
            {(job.state === 'submitted' || job.state === 'fetching') && <>
              <Button type="button" onClick={() => void run({ op: 'poll', id: job.id })}>{t('art.poll')}</Button>
              <Button type="button" variant="outline" onClick={() => void run({ op: 'pause', id: job.id })}>{t('art.pause')}</Button>
            </>}
            {job.state === 'paused' && <Button type="button" onClick={() => void run({ op: 'resume', id: job.id })}>{t('art.resume')}</Button>}
            {job.image && <>
              <Button type="button" variant="outline" onClick={() => void run({ op: 'image', id: job.id })}>{t('art.image')}</Button>
              {!job.adopted && <Button type="button" onClick={() => void run({ op: 'adopt', id: job.id })}>{t('art.adopt')}</Button>}
              {excerpt && <Button type="button" variant="outline" onClick={() => void run({ op: 'bind', id: job.id, excerpt })}>{t('art.bind')}</Button>}
              {job.anchor && <Button type="button" variant="ghost" onClick={() => void run({ op: 'detach', id: job.id })}>{t('art.detach')}</Button>}
              <Button type="button" variant="outline" onClick={() => void run({ op: 'export', id: job.id })}>{t('art.export')}</Button>
              {job.adopted && job.anchor && <Button type="button" variant="outline" onClick={() => void run({ op: 'chapter', id: job.id })}>{t('art.chapter')}</Button>}
            </>}
            <Button type="button" variant="ghost" onClick={() => setPrompt(job.prompt)}>{t('art.reuse')}</Button>
          </div>
        </fieldset>)}
      </div>
    </div>
  </section>
}
