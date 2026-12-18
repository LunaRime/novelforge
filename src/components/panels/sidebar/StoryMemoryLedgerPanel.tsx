import { useCallback, useEffect, useRef, useState } from 'react'
import { BookOpen } from 'lucide-react'
import type { StoryMemoryFactView } from '../../../core'
import { useTranslation } from '../../../hooks/useTranslation'
import { ipc } from '../../../services/ipc-client'
import { renderLog } from '../../../services/render-logger'
import type { CharacterEvidenceScope, StoryMemoryJobStatus, StoryMemoryRunResult, StoryMemoryStatusView } from '../../../shared/story-memory-ipc'
import { useLLMStore } from '../../../stores/llm-store'
import { Button } from '../../ui/Button'
import { confirm } from '../../ui/Confirm'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '../../ui/Dialog'
import { toast } from '../../ui/Toast'
import { Input } from '../../ui/Input'

const jobLabels = {
  pending: 'memoryLedger.jobPending', running: 'memoryLedger.jobRunning', committed: 'memoryLedger.jobCommitted',
  failed: 'memoryLedger.jobFailed', obsolete: 'memoryLedger.jobObsolete',
} as const satisfies Record<StoryMemoryJobStatus, string>

const runLabels = {
  disabled: 'memoryLedger.disabled', idle: 'memoryLedger.noQueuedJobs', committed: 'memoryLedger.jobCommitted',
  failed: 'memoryLedger.jobFailed', obsolete: 'memoryLedger.jobObsolete', unavailable: 'memoryLedger.loadFailed',
  'model-required': 'memoryLedger.modelRequired', busy: 'memoryLedger.jobRunning',
} as const satisfies Record<StoryMemoryRunResult['status'], string>

const hierarchyLabels = {
  arc: 'memoryLedger.arc', volume: 'memoryLedger.volume', book: 'memoryLedger.book',
} as const

type Props = { scopeKey: string; fileToken?: string; disabled?: boolean; characterUid?: string }
type Action = 'enable' | 'run' | 'retry' | 'resolve' | 'export'
type Status = { view: StoryMemoryStatusView | null; failed?: true }

export default function StoryMemoryLedgerPanel({ scopeKey, ...props }: Props) {
  // 同一路径重新打开也会换会话。旧请求的结果不进入新面板。
  return <StoryMemoryLedgerEntry key={scopeKey} {...props} />
}

function StoryMemoryLedgerEntry({ fileToken, disabled, characterUid }: Omit<Props, 'scopeKey'>) {
  const { t } = useTranslation()
  const title = t(characterUid ? 'memoryLedger.characterTitle' : 'memoryLedger.title')
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<Action>()
  const [feedback, setFeedback] = useState('')
  const [chapter, setChapter] = useState('')
  const [useCharacterPov, setUseCharacterPov] = useState(false)
  const [evidenceScope, setEvidenceScope] = useState<CharacterEvidenceScope>()
  const actionOwner = useRef<AbortController | null>(null)
  const session = useRef<AbortController | null>(null)
  const readSequence = useRef(0)

  const refresh = useCallback((scope: AbortController, synchronize = false) => {
    const read = ++readSequence.current
    const readStatus = () => {
      if (characterUid && evidenceScope) return ipc.invoke('memory-v2:status', fileToken, characterUid, evidenceScope)
      if (characterUid) return ipc.invoke('memory-v2:status', fileToken, characterUid)
      return ipc.invoke('memory-v2:status', fileToken)
    }
    const statusRequest = readStatus().then(async view => {
      if (!synchronize || !view?.enabled || scope.signal.aborted || read !== readSequence.current) return view
      // 打开或手动刷新时只做来源对账，模型调用仍由显式更新或正式稿提交触发。
      return await ipc.invoke('memory-v2:sync', fileToken) ? readStatus() : null
    })
    return statusRequest.then(view => {
      if (!scope.signal.aborted && read === readSequence.current) setStatus({ view, ...(view === null ? { failed: true } : {}) })
    }, () => {
      if (!scope.signal.aborted && read === readSequence.current) setStatus({ view: null, failed: true })
    })
  }, [fileToken, characterUid, evidenceScope])

  useEffect(() => {
    if (!open) return
    const scope = new AbortController()
    session.current = scope
    void refresh(scope, !evidenceScope)
    return () => { scope.abort(); session.current = null }
  }, [open, refresh, evidenceScope])

  const perform = async (action: Action, run: (scope: AbortController) => Promise<string | undefined>) => {
    const scope = session.current
    if (!scope || actionOwner.current === scope || disabled) return
    actionOwner.current = scope
    setBusy(action)
    setFeedback('')
    try {
      const message = await run(scope)
      if (scope.signal.aborted || !message) return
      setFeedback(message)
      if (action !== 'run') {
        renderLog('info', 'Save:StoryMemory', message)
        toast.success(message)
      }
      await refresh(scope)
    } catch {
      if (scope.signal.aborted) return
      const message = t('memoryLedger.operationFailed')
      renderLog('warn', 'Save:StoryMemory', message)
      setFeedback(message)
      toast.error(message)
      await refresh(scope)
    } finally {
      if (actionOwner.current === scope) actionOwner.current = null
      if (!scope.signal.aborted) setBusy(undefined)
    }
  }

  const enable = () => perform('enable', async scope => {
    const agreed = await confirm(t('memoryLedger.optIn'), { title: t('memoryLedger.enable'), confirmText: t('memoryLedger.enable') })
    if (!agreed || scope.signal.aborted) return
    if (!await ipc.invoke('memory-v2:enable', fileToken)) throw new Error('memory-enable')
    return t('memoryLedger.enabled')
  })

  const runNext = () => perform('run', async () => {
    const modelId = useLLMStore.getState().getModelForPurpose('summarize') ?? undefined
    const result = await ipc.invoke('memory-v2:run', fileToken, modelId)
    return t(runLabels[result.status])
  })

  const retry = (jobId: string) => perform('retry', async () => {
    if (!await ipc.invoke('memory-v2:retry', jobId, fileToken)) throw new Error('memory-retry')
    return t('memoryLedger.jobPending')
  })

  const resolve = (candidateId: string, choice: 'keep-current' | 'accept-candidate') => perform('resolve', async scope => {
    const agreed = await confirm(t('memoryLedger.resolveConfirm'), { title: t('memoryLedger.conflictTitle') })
    if (!agreed || scope.signal.aborted) return
    if (!await ipc.invoke('memory-v2:resolve', candidateId, choice, fileToken)) throw new Error('memory-conflict')
    return t('memoryLedger.conflictSaved')
  })

  const exportLedger = () => perform('export', async scope => {
    // 使用系统保存对话框授权所选位置。文件名固定，导出的正文只经过现有文件写入通道。
    const content = await ipc.invoke('memory-v2:export', fileToken)
    if (scope.signal.aborted) return
    if (content === null) throw new Error('memory-export')
    const destination = await ipc.invoke('dialog:save-file', { defaultName: 'Threadwren-Story-Memory.json', title: t('memoryLedger.export') })
    if (!destination || scope.signal.aborted) return
    if (!(await ipc.invoke('fs:write-file', destination, content)).success) throw new Error('memory-export-write')
    return t('memoryLedger.exported')
  })

  const view = status?.view
  const controlsDisabled = Boolean(busy || disabled)
  const targetChapter = /^[1-9][0-9]{0,8}$/.test(chapter) ? Number(chapter) : 0
  return (
    <Dialog open={open} onOpenChange={next => {
      if (!next) session.current?.abort()
      else { setStatus(undefined); setFeedback(''); setBusy(undefined) }
      setOpen(next)
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="lg" disabled={disabled} className="w-full justify-start px-2">
          <BookOpen size={14} aria-hidden="true" />{title}
        </Button>
      </DialogTrigger>
      <DialogContent preventOutsideClose className="nf-memory-ledger flex max-h-[85dvh] w-[calc(100%-2rem)] max-w-2xl flex-col overflow-hidden">
        <DialogHeader className="shrink-0 pr-12">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t(characterUid ? 'memoryLedger.characterDescription' : 'memoryLedger.description')}</DialogDescription>
        </DialogHeader>
        <div aria-busy={!status || Boolean(busy)} className="flex min-h-0 flex-col gap-4 overflow-auto p-4 text-sm">
          {!status && <p role="status">{t('status.loading')}</p>}
          {status?.failed && <div role="alert" className="flex flex-wrap items-center justify-between gap-3">
            <p>{t('memoryLedger.loadFailed')}</p>
            <Button type="button" variant="outline" onClick={() => { if (session.current) void refresh(session.current, true) }}>{t('action.retry')}</Button>
          </div>}
          {feedback && <p role="status">{feedback}</p>}
          {characterUid && (view?.enabled || evidenceScope) && <div className="flex flex-wrap items-end gap-2">
            <label className="grid min-w-0 gap-1">
              {t('memoryLedger.targetChapter')}
              <Input value={chapter} onChange={event => setChapter(event.target.value)} inputMode="numeric" maxLength={9} />
            </label>
            <label className="flex min-h-8 items-center gap-2">
              <input type="checkbox" checked={useCharacterPov} onChange={event => setUseCharacterPov(event.target.checked)} />
              {t('memoryLedger.useCharacterPov')}
            </label>
            <Button type="button" variant="outline" disabled={controlsDisabled || !targetChapter} onClick={() => {
              setStatus(undefined)
              setEvidenceScope({ targetChapter, useCharacterPov })
            }}>{t('memoryLedger.applyChapter')}</Button>
            {evidenceScope && <Button type="button" variant="ghost" disabled={controlsDisabled} onClick={() => {
              setStatus(undefined); setEvidenceScope(undefined); setChapter(''); setUseCharacterPov(false)
            }}>{t('memoryLedger.clearChapter')}</Button>}
          </div>}
          {view && !view.enabled && (characterUid ? <p>{t('memoryLedger.disabled')}</p> : <div className="space-y-2">
            <p>{t('memoryLedger.optIn')}</p>
            <Button type="button" disabled={controlsDisabled} onClick={() => void enable()}>{t('memoryLedger.enable')}</Button>
          </div>)}
          {view?.enabled && <>
            <div className="flex flex-wrap items-center gap-2">
              {!characterUid && <Button type="button" variant="ai" disabled={controlsDisabled} onClick={() => void runNext()}>{t('memoryLedger.update')}</Button>}
              <Button type="button" variant="outline" disabled={controlsDisabled} onClick={() => {
                if (session.current) void refresh(session.current, true)
              }}>{t('action.refresh')}</Button>
              {!characterUid && <Button type="button" variant="outline" disabled={controlsDisabled} onClick={() => void exportLedger()}>{t('memoryLedger.export')}</Button>}
            </div>
            {view.reconciling && <p role="status">{t('memoryLedger.reconciling')}</p>}
            {busy === 'run' && <p role="status">{t('memoryLedger.jobRunning')}</p>}
            {!characterUid && <section className="space-y-2">
              <h3 className="font-medium">{t('memoryLedger.jobs')}</h3>
              {view.jobs.length === 0 ? <p className="text-[var(--color-text-muted)]">{t('memoryLedger.noQueuedJobs')}</p> :
                <ul className="space-y-2">{view.jobs.map(job => <li key={job.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] pt-2">
                  <span>{t('memoryLedger.jobChapter').replace('{chapter}', String(job.storySeq))} <span className="text-[var(--color-text-muted)]">{t(jobLabels[job.status])}</span></span>
                  {job.status === 'failed' && <Button type="button" size="sm" variant="outline" disabled={controlsDisabled}
                    onClick={() => void retry(job.id)}>{t('action.retry')}</Button>}
                </li>)}</ul>}
            </section>}
            <section className="space-y-2">
              <h3 className="font-medium">{t('memoryLedger.facts')}</h3>
              {view.facts.length === 0 ? <p className="text-[var(--color-text-muted)]">{t('memoryLedger.noFacts')}</p> :
                <ul className="space-y-2">{view.facts.map(fact => <li key={fact.versionId}><FactEvidence fact={fact} /></li>)}</ul>}
            </section>
            {view.conflicts.length > 0 && <section className="space-y-2">
              <h3 className="font-medium">{t('memoryLedger.conflicts')}</h3>
              {view.conflicts.map(({ candidate, current }) => <div key={`${candidate.versionId}:${current.versionId}`} className="space-y-2 rounded border border-[var(--color-border)] p-3">
                <FactEvidence fact={current} label={t(current.status === 'active' ? 'memoryLedger.currentFact' : 'memoryLedger.historicalFact')} />
                <FactEvidence fact={candidate} label={t('memoryLedger.candidateFact')} />
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={controlsDisabled || current.status !== 'active'} onClick={() => void resolve(candidate.versionId, 'keep-current')}>{t('memoryLedger.keepCurrent')}</Button>
                  <Button type="button" size="sm" variant="outline" disabled={controlsDisabled} onClick={() => void resolve(candidate.versionId, 'accept-candidate')}>{t('memoryLedger.acceptCandidate')}</Button>
                </div>
              </div>)}
            </section>}
            {view.hierarchy.length > 0 && <section className="space-y-2">
              <h3 className="font-medium">{t('memoryLedger.checkpoints')}</h3>
              <ul className="space-y-1">{view.hierarchy.map(item => <li key={`${item.kind}:${item.key}`}>
                <details>
                  <summary className="cursor-pointer break-all">{t(hierarchyLabels[item.kind])} {item.key}</summary>
                  <ul className="list-inside list-disc break-words pl-3">{item.entries?.map((entry, index) => <li key={index}>{entry.text}</li>)}</ul>
                </details>
              </li>)}</ul>
            </section>}
            {view.legacy.length > 0 && <section className="space-y-2">
              <h3 className="font-medium">{t('memoryLedger.legacyCandidates')}</h3>
              <ul className="list-inside list-disc">{view.legacy.map(item => <li key={item.id} className="break-all">{item.name}</li>)}</ul>
            </section>}
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function FactEvidence({ fact, label }: { fact: StoryMemoryFactView; label?: string }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1 break-words">
      {label && <p className="text-xs font-medium text-[var(--color-text-secondary)]">{label}</p>}
      <p className="whitespace-pre-wrap">{fact.value}</p>
      <blockquote className="whitespace-pre-wrap border-l border-[var(--color-border)] pl-2 text-xs text-[var(--color-text-secondary)]">{fact.evidence.quote}</blockquote>
      <p className="break-all text-xs text-[var(--color-text-muted)]">
        {t('memoryLedger.source').replace('{source}', () => fact.source.sourceId).replace('{revision}', () => fact.source.revisionId)
          .replace('{start}', String(fact.evidence.startOffset)).replace('{end}', String(fact.evidence.endOffset))}
      </p>
    </div>
  )
}
