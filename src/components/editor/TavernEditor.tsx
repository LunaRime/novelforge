import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { requestStreamText } from '../../services/llm/request-stream-text'
import { renderLog } from '../../services/render-logger'
import { tavernRequest } from '../../services/tavern'
import { nextSeat, presentSeats } from '../../shared/tavern'
import type { TavernCommand, TavernKind, TavernLobby, TavernScope, TavernTable } from '../../shared/tavern'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useLLMStore } from '../../stores/llm-store'
import { useProjectStore } from '../../stores/project-store'
import { TavernTransferPanel } from './TavernTransferPanel'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/Select'
import { Textarea } from '../ui/Textarea'
import { toast } from '../ui/Toast'

const kinds = ['speech', 'action', 'scene'] as const

/** 每次操作单独计时，日志不记录角色台词和模型输出。 */
function startSaveTimer() {
  const start = performance.now()
  return (message: string) => {
    renderLog('info', 'Save:Tavern', message + ' ' + Math.round(performance.now() - start) + ' ms')
    toast.success(message)
  }
}

export default function TavernEditor({ tab }: { tab: EditorTab }) {
  const project = useProjectStore(state => state.currentProject)
  if (!project?.writeToken) return null
  return <Scene key={project.writeToken} tab={tab} projectName={project.name}
    scope={{ projectPath: project.path, writeToken: project.writeToken }} />
}

function Scene({ tab, projectName, scope }: { tab: EditorTab; projectName: string; scope: TavernScope }) {
  const { t } = useTranslation()
  const [lobby, setLobby] = useState<TavernLobby>()
  const [table, setTable] = useState<TavernTable>()
  const [uid, setUid] = useState('')
  const [guests, setGuests] = useState<string[]>([])
  const [target, setTarget] = useState(tab.tavern?.target ?? '')
  const [whisper, setWhisper] = useState(tab.tavern?.whisper ?? false)
  const [parent, setParent] = useState<TavernTable>()
  const [kind, setKind] = useState<TavernKind>('speech')
  const [text, setText] = useState(tab.tavern?.draft ?? '')
  const [transfer, setTransfer] = useState(false)
  const [busy, setBusy] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const operation = useRef<AbortController | null>(null)
  const timeline = useRef<HTMLOListElement>(null)
  const models = useLLMStore(s => s.models)
  const defaultId = useLLMStore(s => s.defaultModelId)
  const [chosen, setChosen] = useState('')
  const available = models.filter(m => !m.purposes.includes('embedding') || m.purposes.includes('generation'))
  const model = available.find(item => item.id === (chosen || defaultId))
  const { projectPath, writeToken } = scope
  const { uid: entryUid, conversationId, legacyName } = tab.tavern ?? {}
  const [tableId, setTableId] = useState(tab.tavern?.tableId)

  // 同一路径重开也重建组件。切走标签只取消本次请求，已保存的待回应回合留给作者处理。
  useEffect(() => {
    const controller = new AbortController()
    operation.current = controller
    const source = { projectPath, writeToken }
    void Promise.all([ipc.invoke('tavern:list', source), tableId ? ipc.invoke('tavern:read', source, tableId) : undefined])
      .then(async ([data, saved]) => {
        const original = saved?.parentBranchId ? await ipc.invoke('tavern:read', source, saved.parentBranchId) : undefined
        if (controller.signal.aborted) return
        setParent(original)
        const matches = data.characters.filter(c => entryUid ? c.uid === entryUid : c.name === legacyName)
        setUid(matches.length === 1 ? matches[0].uid : '')
        setLobby(data)
        setTable(saved)
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      }).finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => { operation.current?.abort() }
  }, [projectPath, writeToken, entryUid, legacyName, tableId, reload])

  useEffect(() => {
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight
  }, [table])

  function updateText(value: string) {
    setText(value)
    // 未发送的台词跟随当前标签，在切换稿纸时保留，但不写进作品或模型请求。
    useEditorStore.setState(state => ({ tabs: state.tabs.map(item => item.id === tab.id
      ? { ...item, tavern: { ...item.tavern, draft: value } } : item) }))
  }

  function audience(id: string, privateMessage: boolean) {
    setTarget(id)
    setWhisper(privateMessage)
    useEditorStore.setState(state => ({ tabs: state.tabs.map(item => item.id === tab.id
      ? { ...item, tavern: { ...item.tavern, target: id, whisper: privateMessage } } : item) }))
  }

  function navigate(id?: string) {
    if (id !== tableId) audience('', false)
    setGuests([])
    operation.current = null
    setBusy(true)
    setFailed(false)
    if (id !== tableId) setText('')
    setTable(undefined)
    setTableId(id)
    if (id === tableId) setReload(n => n + 1)
    useEditorStore.setState(state => ({ tabs: state.tabs.map(item => item.id === tab.id
      ? { ...item, tavern: { ...item.tavern, tableId: id, draft: id === tableId ? text : '' } } : item) }))
  }

  async function perform(cmd: TavernCommand | 'export') {
    if (busy) return
    const controller = new AbortController()
    const { signal } = controller
    operation.current = controller
    const savedFeedback = startSaveTimer()
    setBusy(true)
    setFailed(false)
    let waiting = false
    try {
      if (cmd === 'export') {
        const destination = await ipc.invoke('dialog:save-file', { defaultName: 'Tavern.json', title: t('tavern.download') })
        if (!destination || signal.aborted) return
        if (!(await ipc.invoke('fs:write-file', destination, JSON.stringify(table, null, 2))).success) throw new Error('export')
      } else {
        let { table: saved, context } = await ipc.invoke('tavern:commit', scope, cmd)
        signal.throwIfAborted()
        if (cmd.type === 'create' || cmd.type === 'fork') {
          navigate(saved.id)
          savedFeedback(t('tavern.saved'))
          return
        }
        setTable(saved)
        if (cmd.type === 'send') updateText('')
        if (cmd.type === 'leave') audience('', false)
        // 每一席拿到正式回执后才启动下一席，停止后保留未答的占位。
        while (context && model) {
          waiting = true
          setGenerating(true)
          const reply = await requestStreamText(tavernRequest(saved, context, model), signal)
          signal.throwIfAborted()
          const taskId = saved.turns.at(-1)?.taskId
          if (!taskId || !reply.trim()) throw new Error('empty')
          const result = await ipc.invoke('tavern:commit', scope,
            { type: 'answer', id: saved.id, revision: saved.revision, taskId, reply })
          signal.throwIfAborted()
          setTable(result.table)
          const next = result.table.turns.at(-1)
          if (next?.status !== 'pending' || next.taskId || result.table.calls >= result.table.budget) break
          const following = await ipc.invoke('tavern:commit', scope, { type: 'retry', id: saved.id,
            revision: result.table.revision, modelId: model.id })
          setTable(following.table)
          signal.throwIfAborted()
          saved = following.table
          context = following.context
        }
      }
      if (!signal.aborted) savedFeedback(t('tavern.saved'))
    } catch (error) {
      if (!signal.aborted) {
        const message = t(waiting ? 'tavern.interrupted' : 'tavern.failed')
        renderLog('error', 'Save:Tavern', message + ' ' + (error instanceof Error ? error.name : 'IPC'))
        toast.error(message)
        setFailed(true)
      }
    } finally {
      if (operation.current === controller) {
        setGenerating(false)
        setBusy(false)
      }
    }
  }

  const seats = table ? presentSeats(table) : []
  const seatName = (id: string) => lobby?.characters.find(c => c.uid === id)?.name
  const label = (id: string) => seatName(id) ?? (id === table?.characterUid ? table.name : id)
  const pending = table?.turns.at(-1)?.status === 'pending'
  const exhausted = !!table && table.calls >= table.budget
  const cursor = { id: table?.id ?? '', revision: table?.revision ?? 0 }
  const action = { type: 'send', ...cursor, text, kind, modelId: null,
    ...(target ? { target, whisper } : {}) } as const
  const staleTarget = !!target && !seats.includes(target)
  const next = table && !staleTarget && (pending ? table.turns.at(-1)?.responder ?? table.characterUid : nextSeat(table, action))
  const name = next && seatName(next)
  const send = (modelId: string | null) => void perform({ ...action, modelId })
  if (transfer && table) return <TavernTransferPanel table={table} parent={parent} scope={scope} back={() => setTransfer(false)} />
  const point = parent?.turns.find(turn => turn.id === table?.forkEventId)
  return (
    <section className="h-full overflow-auto bg-[var(--color-editor-bg)] text-sm text-[var(--color-text)]">
      <div className="mx-auto flex h-full max-w-3xl flex-col gap-4 p-5 [overflow-wrap:anywhere]">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs text-[var(--color-text-muted)]">{projectName} · {t('tavern.title')}</p>
            <h2 className="mt-1 text-lg font-semibold">{table?.place ?? t('tavern.create')}</h2>
          </div>
          {(tableId || table) && <Button variant="outline" disabled={busy} onClick={() => navigate()}>{t('tavern.back')}</Button>}
        </header>
        {failed && <div role="alert" className="flex flex-wrap items-center gap-2">
          {t(pending ? 'tavern.interrupted' : 'tavern.failed')}
          <Button variant="outline" disabled={busy} onClick={() => navigate(tableId)}>{t('tavern.reload')}</Button>
        </div>}
        {!table && busy && <p role="status">{t('status.loading')}</p>}
        {lobby && !table && !tableId && <>
          {lobby.tables.length > 0 && <div className="grid gap-1">
            <h3 className="text-xs text-[var(--color-text-muted)]">{t('tavern.recent')}</h3>
            <div className="max-h-40 overflow-auto">
              {lobby.tables.map(item => <Button key={item.id} variant="ghost" disabled={busy}
                className="h-auto w-full justify-start whitespace-normal text-left" onClick={() => navigate(item.id)}>
                {item.place} · {lobby.characters.find(c => c.uid === item.characterUid)?.name ?? item.name}
                {item.parentBranchId && ' · ' + t('tavern.branch') + ' ' + item.id.slice(0, 6)}
                {item.closed && ' · ' + t('tavern.closed')}
              </Button>)}
            </div>
          </div>}
          {!lobby.characters.length ? <p>{t('tavern.missing')}</p> : (
            <form className="grid gap-4 pb-5" onSubmit={event => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              void perform({ type: 'create', setup: { characterUid: uid, guests, conversationId, chapter: Number(form.get('chapter')),
                place: String(form.get('place')), goal: String(form.get('goal')), author: String(form.get('author')), budget: Number(form.get('budget')) } })
            }}>
              {legacyName && <p>{legacyName} · {t('tavern.legacy')}</p>}
              <Select value={uid} onValueChange={value => { setUid(value); setGuests([]) }} disabled={busy}>
                <SelectTrigger aria-label={t('tavern.choose')}><SelectValue placeholder={t('tavern.choose')} /></SelectTrigger>
                <SelectContent>{lobby.characters.map(c => <SelectItem key={c.uid} value={c.uid}>{c.name}</SelectItem>)}</SelectContent>
              </Select>
              {uid && lobby.characters.length > 1 && <details>
                <summary className="cursor-pointer">{t('tavern.invite')} · {guests.length}/2</summary>
                <div className="mt-2 flex max-h-36 flex-wrap gap-2 overflow-auto">
                  {lobby.characters.filter(c => c.uid !== uid).map(c => <Button type="button" key={c.uid}
                    variant="outline" active={guests.includes(c.uid)} aria-pressed={guests.includes(c.uid)}
                    disabled={busy || (!guests.includes(c.uid) && guests.length >= 2)}
                    onClick={() => setGuests(guests.includes(c.uid) ? guests.filter(id => id !== c.uid) : [...guests, c.uid])}>
                    {guests.includes(c.uid) && '✓ '}{c.name}
                  </Button>)}
                </div>
              </details>}
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
                <label>{t('tavern.place')}<Input required name="place" maxLength={160} disabled={busy} /></label>
                <label>{t('tavern.author')}<Input required name="author" maxLength={128} disabled={busy} /></label>
                <label>{t('tavern.chapter')}<Input name="chapter" type="number" min={1} defaultValue={tab.chapterNumber ?? 1} required disabled={busy} /></label>
                <label>{t('tavern.budget')}<Input name="budget" type="number" min={1} max={100} defaultValue={20} required disabled={busy} /></label>
              </div>
              <label>{t('tavern.goal')}<Textarea required name="goal" maxLength={500} rows={3} disabled={busy} /></label>
              <Button type="submit" className="justify-self-start" disabled={busy || !uid}>{t('tavern.create')}</Button>
            </form>
          )}
        </>}
        {table && <>
          <div className="grid gap-1">
            <p className="text-xs text-[var(--color-text-secondary)]">{t('tavern.opening').replace('{n}', String(table.chapter))}
              {' · '}{table.author} ↔ {seats.map(label).join(' / ')}{' · '}
              {t('tavern.calls').replace('{used}', String(table.calls)).replace('{limit}', String(table.budget))}</p>
            <p className="whitespace-pre-wrap">{table.goal}</p>
            {table.turns.length > 0 && <Button className="justify-self-start" variant="outline" disabled={busy}
              onClick={() => setTransfer(true)}>{t('tavern.transfer')}</Button>}
            {parent && point && <details>
              <summary className="cursor-pointer">{t('tavern.compare')} · {point.seq}</summary>
              <div className="grid max-h-48 grid-cols-2 gap-3 overflow-auto text-xs">
                {[parent, table].map(branch => <div key={branch.id}>
                  <strong>{branch === parent ? t('tavern.original') : t('tavern.branch')}</strong>
                  {branch.turns.slice(point.seq - 1).map(row => <p key={row.id}>{row.privateTo && t('tavern.whisper') + ' · '}
                    {row.departing ? label(row.departing) + ' · ' + t('tavern.leave') : row.text} {row.reply && row.speaker + ' · ' + row.reply}</p>)}
                </div>)}
              </div>
            </details>}
          </div>
          <ol ref={timeline} className="min-h-36 flex-1 space-y-4 overflow-auto border-y border-[var(--color-border)] py-4" aria-live="polite">
            {table.turns.map(turn => <li key={turn.id} className="grid gap-1 whitespace-pre-wrap">
              <p className="text-xs text-[var(--color-text-secondary)]">{turn.seq} · {turn.departing
                ? label(turn.departing) + ' · ' + t('tavern.leave')
                : turn.text ? table.author + ' · ' + t(`tavern.${turn.kind}`) : label(turn.responder ?? table.characterUid)}
                {' · '}{turn.privateTo ? t('tavern.whisper') + ' → ' + label(turn.privateTo) : t('tavern.public')}</p>
              <p>{turn.text}</p>
              {turn.reply && <><p className="mt-2 text-xs text-[var(--color-accent)]">{turn.speaker} · {turn.privateTo ? t('tavern.whisper') : t('tavern.public')}</p><p>{turn.reply}</p></>}
              {turn.status !== 'pending' && <div className="flex flex-wrap gap-1">
                <Button variant="ghost" disabled={busy || !!text} onClick={() => void perform({ type: 'fork', ...cursor, eventId: turn.id })}>{t('tavern.fork')}</Button>
                {turn.reply && <Button variant="ghost" disabled={busy || exhausted || !!text}
                  onClick={() => void perform({ type: 'fork', ...cursor, eventId: turn.id, regenerate: true })}>{t('tavern.regenerate')}</Button>}
              </div>}
            </li>)}
          </ol>
          {!table.closed && <div className="grid gap-2">
            {generating ? <div role="status">{t('tavern.busy')} <Button variant="outline" onClick={() => operation.current?.abort()}>{t('action.stop')}</Button></div>
              : pending && !failed && <p>{t('tavern.interrupted')}</p>}
            {!name ? <p>{t('tavern.absent')}</p> : exhausted ? <p>{t('tavern.exhausted')}</p> :
              <Select value={model?.id ?? ''} onValueChange={setChosen} disabled={busy}>
                <SelectTrigger aria-label={t('tavern.model')}><SelectValue placeholder={t('error.noDefaultModel')} /></SelectTrigger>
                <SelectContent>{available.map(m =>
                  <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>)}</SelectContent>
              </Select>}
            {pending ? <div className="flex flex-wrap gap-2">
              <Button disabled={busy || exhausted || !name || !model} onClick={() => model && void perform({ type: 'retry', ...cursor, modelId: model.id })}>{t('action.retry')}</Button>
              <Button variant="outline" disabled={busy} onClick={() => void perform({ type: 'skip', ...cursor })}>{t('tavern.skip')}</Button>
            </div> : <>
              {seats.length > 1 && <div className="flex flex-wrap items-center gap-1">
                <Button variant="outline" disabled={busy || whisper} active={!target} onClick={() => audience('', false)}>{t('tavern.auto')}</Button>
                {seats.map(id => <Button key={id} variant="outline" active={id === target} aria-pressed={id === target}
                  disabled={busy} onClick={() => audience(id, whisper)}>{label(id)}</Button>)}
                {target && <>
                  <label><input type="checkbox" checked={whisper} disabled={busy} onChange={e => audience(target, e.target.checked)} /> {t('tavern.whisper')}</label>
                  <Button variant="ghost" disabled={busy || !!text} onClick={() => void perform({ type: 'leave', ...cursor, uid: target })}>{t('tavern.leave')}</Button>
                </>}
              </div>}
              {staleTarget && <Button variant="outline" disabled={busy} onClick={() => audience('', false)}>{t('tavern.publishInstead')}</Button>}
              <div className="flex flex-wrap gap-1">{kinds.map(k =>
                <Button key={k} variant="ghost" aria-pressed={kind === k} active={kind === k} disabled={busy} onClick={() => setKind(k)}>{t(`tavern.${k}`)}</Button>)}</div>
              <Textarea aria-label={t('tavern.input')} placeholder={t('tavern.input')} disabled={busy} value={text} rows={3}
                maxLength={2000} onChange={event => updateText(event.target.value)} />
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy || exhausted || !model || !name || !text.trim()} onClick={() => model && send(model.id)}>{t('tavern.send')}{seats.length > 1 && ' · ' + (name ?? '')}</Button>
                {seats.length > 1 && !target && <Button variant="outline"
                  disabled={busy || !model || !text.trim() || table.calls + seats.length > table.budget || seats.some(id => !seatName(id))}
                  onClick={() => model && void perform({ ...action, modelId: model.id, everyone: true })}>{t('tavern.all')} × {seats.length}</Button>}
                <Button variant="outline" disabled={busy || staleTarget || !text.trim()} onClick={() => send(null)}>{t('tavern.manual')}</Button>
              </div>
            </>}
          </div>}
          <footer className="flex flex-wrap gap-2 pb-4">
            <Button variant="outline" disabled={busy} onClick={() => void perform('export')}>{t('tavern.download')}</Button>
            {table.closed ? <span>{t('tavern.closed')}</span> :
              <Button variant="ghost" disabled={busy || pending} onClick={() => void perform({ type: 'close', ...cursor })}>{t('tavern.close')}</Button>}
          </footer>
        </>}
      </div>
    </section>
  )
}
