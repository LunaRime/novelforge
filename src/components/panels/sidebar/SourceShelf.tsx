import { useEffect, useState } from 'react'
import { useTranslation } from '../../../hooks/useTranslation'
import { openRendererEditorDocument } from '../../../services/editor/open-editor-document'
import { ipc } from '../../../services/ipc-client'
import type { PullCommand, PullResult, Shelf, SourceVersion } from '../../../shared/publication-pull'
import { useEditorStore } from '../../../stores/editor-store'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { toast } from '../../ui/Toast'

type Run = (cmd: PullCommand) => Promise<PullResult | undefined>

export function SourceShelf({ shelf, run, startImport, close }: {
  shelf: Shelf; run: Run; close: () => void; startImport: (rows: NonNullable<PullResult['chapters']>) => void
}) {
  const { t, locale } = useTranslation()
  const [opened, setOpened] = useState<{ version: SourceVersion; body: string }>()
  const [filter, setFilter] = useState('')
  const rows = shelf.versions.filter(({ book, entry }) =>
    [book.title, book.author, entry.title, String(entry.chapter), book.work].some(value => value.includes(filter)))
  async function read(version: SourceVersion) {
    const result = await run({ type: 'read', id: version.id })
    if (result?.body) setOpened({ version, body: result.body })
  }
  async function importBook(version: SourceVersion) {
    // 同一作品的每个远端章节只取最近保存的版本。跨站同章永远不自动拼接。
    const latest = new Map<string, string>()
    for (const row of shelf.versions) {
      if (row.book.key === version.book.key && !latest.has(row.entry.id)) latest.set(row.entry.id, row.id)
    }
    const result = await run({ type: 'import', ids: [...latest.values()] })
    if (result?.chapters) startImport(result.chapters)
  }
  return <section className="grid gap-3 border-t border-[var(--color-border)] pt-3">
    <h3 className="font-semibold">{t('pull.shelf')} · {shelf.versions.length}</h3>
    {!shelf.versions.length ? <p>{t('pull.empty')}</p> : <>
      <Input aria-label={t('pull.filter')} placeholder={t('pull.filter')} value={filter} onChange={e => setFilter(e.target.value)} />
      <div className="max-h-60 space-y-2 overflow-auto">
        {rows.map(row => <Button key={row.id} className="h-auto w-full justify-start whitespace-normal text-left"
          active={opened?.version.id === row.id} variant="outline" onClick={() => void read(row)}>
          <span>{t(`pull.${row.book.binding.kind}`)} · {row.book.title} · {row.book.author} · #{row.book.work}
            {'status' in row.book.binding && ' · ' + t(`pull.${row.book.binding.status}`)}
            <br />{t('chapter.label').replace('{n}', String(row.entry.chapter))} · {row.entry.title}
            {' · '}{new Date(row.fetched).toLocaleString(locale)} · {row.hash.slice(0, 8)}
            {row.missing && ' · ' + t('pull.missing')}</span>
        </Button>)}
      </div>
    </>}
    {opened && <article key={opened.version.id} className="grid gap-3">
      <strong>{t('pull.read')} · {opened.version.book.title} · {opened.version.entry.title}</strong>
      <p className="select-text text-xs">{opened.version.book.address} · {opened.version.entry.id}</p>
      <div className="max-h-72 select-text overflow-auto whitespace-pre-wrap">{opened.body}</div>
      {opened.version.book.binding.kind !== 'atom' && <>
        <Compare close={close} version={opened.version} body={opened.body} run={run} />
        <Button variant="outline" className="h-auto whitespace-normal" onClick={() => void importBook(opened.version)}>{t('pull.import')}</Button>
      </>}
    </article>}
  </section>
}

function Compare({ version, body, run, close }: { version: SourceVersion; body: string; run: Run; close: () => void }) {
  const { t } = useTranslation()
  const [chapter, setChapter] = useState(String(version.entry.chapter))
  const [drafts, setDrafts] = useState<{ id: number; version: number }[]>([])
  const [compare, setCompare] = useState<PullResult['comparison']>()
  const [proposal, setProposal] = useState<number>()
  const dirty = useEditorStore(s => !!compare && s.tabs.some(tab => tab.docId === compare.draftId && (tab.dirty || tab.inlineSession)))
  useEffect(() => {
    let current = true
    const n = Number(chapter)
    if (Number.isSafeInteger(n) && n > 0) void ipc.invoke('db:draft-list', n).then(list => {
      if (current) setDrafts(list.filter(row => !['archived', 'finalized'].includes(row.status)))
    }).catch(() => { if (current) toast.error(t('pull.failed')) })
    return () => { current = false }
  }, [chapter, t])
  async function select(draftId: number) {
    setProposal(undefined)
    const value = await run({ type: 'compare', id: version.id, draftId })
    setCompare(value?.comparison)
  }
  async function propose() {
    if (!compare || dirty) return
    const { draftId, expectedUpdatedAt, expectedHash } = compare
    const result = await run({ type: 'propose', id: version.id, draftId, expectedUpdatedAt, expectedHash })
    if (result?.proposalId) setProposal(result.proposalId)
    else setCompare(undefined)
  }
  return <div className="grid gap-2">
    <label>{t('pull.compare')} · {t('pub.chapterNumber')}
      <Input type="number" min={1} value={chapter} onChange={e => {
        setChapter(e.target.value); setCompare(undefined); setProposal(undefined); setDrafts([])
      }} />
    </label>
    <div className="flex flex-wrap gap-2">
      {!drafts.length && <p>{t('tavern.none')}</p>}
      {drafts.map(row => <Button variant="outline" key={row.id} active={row.id === compare?.draftId}
        onClick={() => void select(row.id)}>{t('editor.draft')} #{row.id} · v{row.version}</Button>)}
    </div>
    {compare && <>
      {compare.conflict && <p role="alert" className="text-[var(--color-warning)]">{t('pull.conflict')}</p>}
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
        {[[t('editor.draft'), compare.local], [t('pull.base'), compare.baseline ?? t('pull.noBase')], [t('pull.remote'), body]]
          .map(([title, text]) => <div key={title}><strong>{title}</strong>
            <p className="max-h-64 select-text overflow-auto whitespace-pre-wrap">{text}</p></div>)}
      </div>
      {dirty && <p role="alert">{t('tavern.dirty')}</p>}
      {proposal ? <Button onClick={() => void openRendererEditorDocument({ kind: 'draft', draftId: compare.draftId,
        name: t('editor.draft') + ' #' + compare.draftId }).then(opened => { if (opened.status === 'opened') close()
          else toast.error(t('pull.failed')) }).catch(() => toast.error(t('pull.failed')))}>
        {t('editor.draft')} #{compare.draftId} · #{proposal}</Button>
        : <Button disabled={dirty || compare.local === body} onClick={() => void propose()}>{t('tavern.proposal')}</Button>}
    </>}
  </div>
}
