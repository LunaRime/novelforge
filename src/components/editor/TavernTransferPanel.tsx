import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { openRendererEditorDocument } from '../../services/editor/open-editor-document'
import { ipc } from '../../services/ipc-client'
import { renderLog } from '../../services/render-logger'
import { tavernAddition, tavernLines, type TavernReceipt, type TavernScope, type TavernTable } from '../../shared/tavern'
import { useEditorStore } from '../../stores/editor-store'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { toast } from '../ui/Toast'

type Draft = { id: number; version: number; status: string }
type Base = Draft & { content: string; updatedAt: number; contentHash: string }
type Props = { scope: TavernScope; table: TavernTable; parent?: TavernTable; back: () => void }
const editable = (draft: Draft) => !['archived', 'finalized'].includes(draft.status)

function selection(branch: TavernTable, picked: string[]) {
  const lines = tavernLines(branch).filter(line => picked.includes(line.key))
  return { tableId: branch.id, keys: lines.map(line => line.key), excerpt: lines.map(line => line.text).join('\n') }
}

/** 对照时两列各保留自己的勾选。只有明确选用的一列能进入提案，避免误带另一条分支的私语。 */
export function TavernTransferPanel({ scope, table, parent, back }: Props) {
  const { t } = useTranslation()
  const panel = useRef<HTMLElement>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [source, setSource] = useState(table)
  const [chapter, setChapter] = useState(String(table.chapter))
  const [drafts, setDrafts] = useState<Draft[]>()
  const [base, setBase] = useState<Base>()
  const [changed, setChanged] = useState<Base | null>()
  const [history, setHistory] = useState<TavernReceipt[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const { projectPath, writeToken } = scope
  const dirty = useEditorStore(s => !!base && s.tabs.some(tab => tab.docId === base.id && (tab.dirty || tab.inlineSession)))
  const chosen = selection(source, picked)
  const valid = chosen.keys.length > 0 && chosen.keys.length <= 100
  const branches = parent ? [parent, table] : [table]

  useEffect(() => {
    let current = true
    const ids = parent ? [parent.id, table.id] : [table.id]
    void Promise.all(ids.map(id => ipc.invoke('tavern:history', { projectPath, writeToken }, id)))
      .then(rows => { if (current) setHistory(rows.flat()) })
      .catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [projectPath, writeToken, parent, table])

  useEffect(() => {
    let current = true
    const n = Number(chapter)
    if (Number.isSafeInteger(n) && n > 0) {
      void ipc.invoke('db:draft-list', n).then(rows => { if (current) setDrafts(rows.filter(editable)) })
        .catch(() => { if (current) setFailed(true) })
    }
    return () => { current = false }
  }, [chapter])

  async function preview(id: number) {
    setBusy(true)
    setBase(undefined)
    setChanged(undefined)
    try {
      const full = await ipc.invoke('db:draft-get-full', id)
      if (full && editable(full)) setBase(full)
      else setChanged(null)
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }

  async function save(draft?: Base) {
    if (!valid || busy || (draft && (dirty || changed !== undefined))) return
    setBusy(true)
    setFailed(false)
    const start = performance.now()
    try {
      const receipt = await ipc.invoke('tavern:transfer', scope, { ...chosen, target: draft ? {
        draftId: draft.id, expectedUpdatedAt: draft.updatedAt, expectedHash: draft.contentHash,
      } : null })
      if (!receipt) {
        // 先锁住旧基线。读取失败、已删除或已定稿时也不能自动重试。
        setChanged(null)
        if (draft) setChanged(await ipc.invoke('db:draft-get-full', draft.id))
        return
      }
      setHistory(rows => [receipt, ...rows.filter(row => row.operationId !== receipt.operationId)])
      const message = t(draft ? 'tavern.created' : 'tavern.inspired')
      renderLog('info', 'Save:Tavern', message + ' ' + Math.round(performance.now() - start) + ' ms')
      toast.success(message)
    } catch {
      setFailed(true)
      renderLog('error', 'Save:Tavern', t('tavern.failed'))
      toast.error(t('tavern.failed'))
    } finally { setBusy(false) }
  }

  return <section ref={panel} className="h-full overflow-auto bg-[var(--color-editor-bg)] text-sm text-[var(--color-text)]">
    <div className="mx-auto grid max-w-3xl gap-4 p-5 [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{table.place} · {t('tavern.transfer')}</h2>
        <Button variant="outline" disabled={busy} onClick={back}>{t('tavern.resume')}</Button>
      </header>
      <p>{table.goal} · {t('tavern.limit')}</p>
      {failed && <p role="alert">{t('tavern.failed')}</p>}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr))]">
        {branches.map(branch => <fieldset key={branch.id} disabled={busy} className="min-w-0 space-y-2">
          <legend>{t(branch === parent ? 'tavern.original' : 'tavern.branch')} · {branch.id.slice(0, 6)}</legend>
          <div className="max-h-56 space-y-2 overflow-auto">
            {tavernLines(branch).map(line => <label key={line.key} className="block cursor-pointer whitespace-pre-wrap">
              <input type="checkbox" checked={picked.includes(line.key)} onChange={e =>
                setPicked(e.target.checked ? [...picked, line.key] : picked.filter(key => key !== line.key))} />
              {' '}{line.seq} · {line.speaker}{line.privateTo && ' · ' + t('tavern.whisper')} — {line.text}
            </label>)}
          </div>
          <p className="whitespace-pre-wrap">{selection(branch, picked).excerpt}</p>
          {parent && <Button variant="outline" disabled={busy} active={branch === source} aria-pressed={branch === source}
            onClick={() => setSource(branch)}>{t('tavern.useExcerpt')}</Button>}
        </fieldset>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <strong>{source.id.slice(0, 6)}</strong>
        <Button variant="outline" disabled={busy || !valid} onClick={() => void save()}>{t('tavern.idea')}</Button>
      </div>
      <label>{t('tavern.target')} · {t('tavern.chapter')}
        <Input type="number" min={1} value={chapter} disabled={busy} onChange={e => {
          setChapter(e.target.value); setDrafts(undefined); setBase(undefined); setChanged(undefined)
        }} />
      </label>
      <div className="flex flex-wrap gap-2">
        {drafts?.length === 0 && <p>{t('tavern.none')}</p>}
        {drafts?.map(row => <Button variant="outline" disabled={busy} active={row.id === base?.id} key={row.id}
          onClick={() => void preview(row.id)}>{t('editor.draft')} #{row.id} · v{row.version}</Button>)}
      </div>
      {base && <div className="grid gap-2">
        <p className="max-h-48 overflow-auto whitespace-pre-wrap">{base.content}</p>
        {valid && <p className="whitespace-pre-wrap text-[var(--color-accent)]">+ {t('tavern.added')}{!base.content && '\n'}{tavernAddition(base.content, chosen.excerpt)}</p>}
        {dirty && <p role="alert">{t('tavern.dirty')}</p>}
        <Button disabled={busy || !valid || dirty || changed !== undefined} onClick={() => void save(base)}>{t('tavern.proposal')}</Button>
      </div>}
      {changed !== undefined && <div role="alert" className="grid gap-2">
        {t('tavern.changed')}
        <p className="max-h-48 overflow-auto whitespace-pre-wrap">{changed?.content}</p>
        {changed && editable(changed) && <Button disabled={busy} onClick={() => {
          setBase(changed); setChanged(undefined)
        }}>{t('tavern.latest')}</Button>}
      </div>}
      <h3>{t('tavern.history')}</h3>
      {history.map(row => <article key={row.operationId} className="space-y-2 border-t border-[var(--color-border)] pt-2">
        <p className="whitespace-pre-wrap">{row.excerpt}</p>
        <div className="flex flex-wrap items-center gap-2">
          {row.tableId.slice(0, 6)}
          <Button variant="ghost" disabled={busy} onClick={() => {
            const branch = branches.find(item => item.id === row.tableId)
            if (!branch) return
            setSource(branch); setPicked(row.keys)
            requestAnimationFrame(() => panel.current?.querySelector('input:checked')?.scrollIntoView({ block: 'center' }))
          }}>{t('tavern.locate')}</Button>
          {row.target && <Button variant="outline" disabled={busy} onClick={() => {
            if (row.target) void openRendererEditorDocument({ kind: 'draft', draftId: row.target.draftId, name: t('editor.draft') + ' #' + row.target.draftId })
              .catch(() => setFailed(true))
          }}>{t('editor.draft')} #{row.target.draftId} · #{row.proposalId}</Button>}
        </div>
      </article>)}
    </div>
  </section>
}
