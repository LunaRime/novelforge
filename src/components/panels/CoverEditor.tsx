import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { renderLog } from '../../services/render-logger'
import type { ArtJob, ArtScope } from '../../shared/artwork'
import { coverFonts, coverLayers, newCover, validatedDesign, type CoverCommand, type CoverDesign,
  type CoverLayer, type CoverResult, type CoverVersion, type LayerName } from '../../shared/cover-design'
import { Button } from '../ui/Button'
import { confirm } from '../ui/Confirm'
import { Input } from '../ui/Input'
import { Textarea } from '../ui/Textarea'
import { toast } from '../ui/Toast'
import { drawBase, drawText, pngBytes } from './cover-canvas'

type Props = { scope: ArtScope; jobs: ArtJob[]; onDirty: (dirty: boolean) => void }
const fontLabels = { serif: 'font.notoSerif', sans: 'font.notoSans', kai: 'font.lxgw' } as const
const selectStyle = 'block w-full min-w-0 rounded border border-[var(--color-border)] bg-[var(--color-editor-bg)] p-2'
const clock = () => performance.now()

export default function CoverEditor({ scope, jobs, onDirty }: Props) {
  const { t } = useTranslation()
  const [design, setDesign] = useState(newCover)
  const [base, setBase] = useState('')
  const [catalog, setCatalog] = useState<CoverResult>({ versions: [] })
  const [selected, setSelected] = useState('')
  const [frozen, setFrozen] = useState('')
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [rendered, setRendered] = useState<CoverDesign>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const canvas = useRef<HTMLCanvasElement>(null)
  const thumb = useRef<HTMLCanvasElement>(null)
  const cache = useRef<{ key: string; value: Promise<HTMLCanvasElement> } | undefined>(undefined)
  const initial = useRef(scope)
  const chosen = catalog.versions.find(v => v.id === selected)
  const current = catalog.versions.find(v => v.id === catalog.current)

  useEffect(() => {
    let active = true
    void ipc.invoke('artwork:command', initial.current, { op: 'cover', command: { action: 'list' } }).then(result => {
      if (!active) return
      if (!result.cover) { setNotice(t('art.storage')); return }
      setCatalog(result.cover)
      setSelected(result.cover.current ?? result.cover.versions[0]?.id ?? '')
    }).catch(() => { if (active) setNotice(t('art.storage')) })
    return () => { active = false }
  }, [t])

  useEffect(() => {
    if (!base) return
    let active = true
    async function paint() {
      try {
        const d = validatedDesign(design)
        const key = [d.base, d.width, d.height, d.zoom, d.panX, d.panY].join('/')
        if (cache.current?.key !== key) cache.current = { key, value: drawBase(d, base) }
        const background = await cache.current.value
        if (!active || !canvas.current || !thumb.current) return
        await drawText(d, background, canvas.current, thumb.current, () => active)
        if (active) { setProblem(''); setRendered(design) }
      } catch (error) {
        if (!active) return
        const code = error instanceof Error ? error.message : ''
        setProblem(t(code === 'font' ? 'cover.missing' : code === 'margin' ? 'cover.overflow' : 'cover.invalid'))
      }
    }
    const timer = window.setTimeout(() => void paint(), 90)
    return () => { active = false; window.clearTimeout(timer) }
  }, [base, design, t])

  function change(next: Partial<CoverDesign>, modified = true) {
    setDesign(old => ({ ...old, ...next }))
    setDirty(modified)
    onDirty(modified)
    setNotice('')
    setFrozen('')
  }
  function layer(key: LayerName, patch: Partial<CoverLayer>) {
    change({ layers: { ...design.layers, [key]: { ...design.layers[key], ...patch } } })
  }
  async function run(command: CoverCommand, restore?: CoverVersion) {
    if (busy) return
    if (restore && dirty && !await confirm(t('cover.discard'))) return
    if (command.action === 'adopt' && !await confirm(t('cover.confirm') + ' · ' + command.id.slice(0, 8))) return
    setBusy(true)
    setNotice('')
    const start = clock()
    try {
      const result = await ipc.invoke('artwork:command', scope, { op: 'cover', command })
      const value = result.cover
      if (!value) {
        if (result.error === 'cancel') return
        throw new Error(t(result.error === 'size' ? 'art.size' : result.error === 'invalid' ? 'cover.invalid' : 'art.storage'))
      }
      if (command.action === 'preview') {
        setFrozen(value.image ?? '')
        return
      }
      if (value.base && value.image) {
        setBase(value.image)
        change(restore?.design ?? { base: value.base }, !restore)
        return
      }
      if (command.action !== 'export') setCatalog(value)
      if (value.saved) {
        setSelected(value.saved)
        setDirty(false)
        onDirty(false)
      }
      const message = t(value.saved ? 'cover.saved' : command.action === 'adopt' ? 'cover.adopted' : 'cover.exported')
      setNotice(message)
      toast.success(message, 1800)
      renderLog('info', 'Save:Cover', message + ' ' + Math.round(clock() - start) + ' ms')
    } catch (error) {
      const message = error instanceof Error && [t('art.size'), t('cover.invalid')].includes(error.message) ? error.message : t('art.storage')
      setNotice(message)
      toast.error(message)
      renderLog('error', 'Save:Cover', message)
    } finally { setBusy(false) }
  }
  async function save() {
    if (!canvas.current || design !== rendered || problem || busy) return
    setBusy(true)
    try {
      const png = await pngBytes(canvas.current)
      await run({ action: 'save', design, png })
    } catch {
      setNotice(t('art.storage'))
      toast.error(t('art.storage'))
      renderLog('error', 'Save:Cover', t('art.storage'))
    }
    finally { setBusy(false) }
  }
  const numeric = (key: 'width' | 'height' | 'maxKiB' | 'quality' | 'zoom' | 'panX' | 'panY' | 'margin', min: number, max: number) =>
    <label className="min-w-0">{t(`cover.${key}`)}<Input type="number" name={key} min={min} max={max} value={design[key]}
      onChange={e => change({ [key]: Number(e.target.value) })} /></label>

  return <div className="mx-auto grid max-w-5xl grid-cols-1 gap-4">
    <div className="flex flex-wrap items-center gap-2">
      <Button disabled={busy} variant="outline" onClick={() => void run({ action: 'import' })}>{t('cover.import')}</Button>
      <label className="min-w-0 flex-1">{t('cover.base')}
        <select className={selectStyle} disabled={busy} value="" onChange={e => void run({ action: 'base', hash: e.target.value })}>
          <option disabled value="">{t('cover.choose')}</option>
          {jobs.filter(j => j.image).map(j => <option value={j.image} key={j.id}>{j.id.slice(0, 8)} · {j.prompt.slice(0, 50)}</option>)}
        </select>
      </label>
    </div>
    <div className="grid items-start gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,19rem),1fr))]">
      <div className="grid min-w-0 gap-2 bg-[var(--color-panel)] @2xl:sticky @2xl:top-0">
        {!base && <p>{t('cover.hint')}</p>}
        <div className={base ? 'relative mx-auto w-fit max-w-full' : 'hidden'}>
          <canvas ref={canvas} className="block max-h-[40vh] max-w-full shadow-[var(--shadow-sm)]" aria-label={t('cover.preview')} />
          <div className="pointer-events-none absolute border border-dashed border-[var(--color-accent)]"
            style={{ insetInline: design.margin + '%', insetBlock: design.margin * design.width / Math.max(1, design.height) + '%' }} />
        </div>
        <div hidden={!base}>
          <canvas ref={thumb} className="mx-auto max-h-28" aria-label={t('cover.thumb')} />
          <p className="text-center">{t('cover.thumb')} · {design.width} × {design.height}</p>
        </div>
        {problem && <p role="alert">{problem}</p>}
        <Button disabled={busy || !base || !!problem || rendered !== design || !dirty} onClick={() => void save()}>{t('cover.save')}</Button>
        {notice && <p role="status">{notice}</p>}
      </div>
      <fieldset disabled={busy} className="grid min-w-0 gap-3">
        {coverLayers.map(key => {
          const item = design.layers[key]
          return <div className="grid min-w-0 gap-2" key={key}>
            <label>{t(`cover.${key}`)}<Textarea name={key} rows={2} maxLength={120} value={item.text}
              onChange={e => layer(key, { text: e.target.value })} /></label>
            <details><summary>{t('cover.type')} · {t(fontLabels[item.font])} · {item.size}%</summary>
              <div className="grid grid-cols-2 gap-2 py-2">
                <select name={key + '-font'} className={selectStyle} aria-label={t('cover.font')} value={item.font}
                  onChange={e => layer(key, { font: e.target.value as CoverLayer['font'] })}>
                  {coverFonts.map(font => <option key={font} value={font}>{t(fontLabels[font])}</option>)}
                </select>
                <select className={selectStyle} aria-label={t('cover.ink')} value={item.ink} onChange={e => layer(key, { ink: e.target.value as CoverLayer['ink'] })}>
                  <option value="light">{t('cover.light')}</option><option value="dark">{t('cover.dark')}</option>
                </select>
                {(['size', 'x', 'y'] as const).map(prop => <label key={prop}>{t(`cover.${prop}`)}
                  <input type="range" className="block w-full" min={prop === 'size' ? 2 : 0} max={prop === 'size' ? 25 : 100}
                    value={item[prop]} onChange={e => layer(key, { [prop]: Number(e.target.value) })} />{item[prop]}%</label>)}
              </div>
            </details>
          </div>
        })}
        <div className="grid grid-cols-2 gap-2">
          {numeric('zoom', 100, 300)}{numeric('margin', 0, 20)}
          {numeric('panX', 0, 100)}{numeric('panY', 0, 100)}
          {numeric('width', 128, 2400)}{numeric('height', 129, 3200)}
          <label>{t('cover.format')}<select name="format" className={selectStyle} value={design.format}
            onChange={e => change({ format: e.target.value as CoverDesign['format'] })}>
            <option value="png">PNG</option><option value="jpeg">JPEG</option>
          </select></label>
          {numeric('maxKiB', 1, 10240)}
          {design.format === 'jpeg' && numeric('quality', 40, 100)}
        </div>
      </fieldset>
    </div>
    <fieldset disabled={busy} className="grid min-w-0 gap-2 border-t border-[var(--color-border)] pt-3">
      <h3>{t('cover.current')} · {current ? current.id.slice(0, 8) + ' ' + current.design.layers.title.text : t('cover.none')}</h3>
      <label>{t('cover.versions')}<select name="versions" className={selectStyle} value={selected}
        onChange={e => { setSelected(e.target.value); setFrozen(''); setNotice('') }}>
        {catalog.versions.map(v => <option key={v.id} value={v.id}>{v.id.slice(0, 8)} · {v.design.layers.title.text} · {v.design.layers.author.text} · {v.design.width} × {v.design.height}</option>)}
      </select></label>
      {chosen && <>
        <p>{chosen.design.format.toUpperCase()} · {chosen.bytes} B · {new Date(chosen.created).toLocaleString()} · SHA-256 {chosen.hash}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void run({ action: 'preview', id: chosen.id })}>{t('cover.view')}</Button>
          <Button variant="outline" onClick={() => void run({ action: 'base', hash: chosen.design.base }, chosen)}>{t('cover.edit')}</Button>
          <Button disabled={catalog.current === chosen.id} onClick={() => void run({ action: 'adopt', id: chosen.id })}>{t('cover.adopt')}</Button>
          <Button variant="outline" onClick={() => void run({ action: 'export', id: chosen.id })}>{t('cover.export')}</Button>
        </div>
        {frozen && <img className="mx-auto max-h-[55vh] max-w-full" src={'data:image/' + chosen.design.format + ';base64,' + frozen} alt={t('cover.view')} />}
      </>}
    </fieldset>
  </div>
}
