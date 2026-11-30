import { useCallback, useEffect, useRef, useState } from 'react'
import { Brain } from 'lucide-react'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { renderLog } from '../../services/render-logger'
import type { ExperienceEntry, ExperienceLearningView, ExperienceScope } from '../../shared/experience-learning'
import { formatLocaleDate } from '../../shared/locale'
import { useLLMStore } from '../../stores/llm-store'
import { Button } from '../ui/Button'
import { Disclosure } from '../ui/Disclosure'
import { confirm } from '../ui/Confirm'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '../ui/Dialog'
import { toast } from '../ui/Toast'

const statusText = {
  candidate: 'learningP4.candidate', active: 'learningP4.active', disputed: 'learningP4.disputed',
  stale: 'learningP4.stale', archived: 'learningP4.archived', revoked: 'learningP4.revoked',
} as const satisfies Record<ExperienceEntry['status'], string>

const receiptText = {
  requested: 'learningP4.candidate', accepted: 'learningP4.accepted', rejected: 'learningP4.rejected',
} as const satisfies Record<ExperienceEntry['outcome'], string>

type Props = { scope: ExperienceScope; scopeKey?: string; fileToken?: string; disabled?: boolean }
type Action = 'activate' | 'revoke' | 'extract'
const clock = () => performance.now()

export default function ExperienceLearningPanel({ scopeKey, ...props }: Props) {
  // 作品切换或重新打开同一路径时重新挂载，阻断旧项目结果渲染。
  return <ExperienceEntryPoint key={scopeKey ?? props.scope} {...props} />
}

function ExperienceEntryPoint({ scope, fileToken, disabled }: Omit<Props, 'scopeKey'>) {
  const { t } = useTranslation()
  const title = t(scope === 'project' ? 'learningP4.project' : 'learningP4.profile')
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<ExperienceLearningView | null>()
  const [busy, setBusy] = useState(false)
  const session = useRef<AbortController | null>(null)
  const owner = useRef<AbortController | null>(null)

  const reading = useRef(0)
  const read = useCallback((current: AbortController) => {
    const sequence = ++reading.current
    return ipc.invoke('experience:list', scope, fileToken).catch(() => null).then(result => {
      if (!current.signal.aborted && reading.current === sequence) setView(result)
    })
  }, [scope, fileToken])

  useEffect(() => {
    if (!open) return
    const current = new AbortController()
    session.current = current
    void read(current)
    return () => {
      current.abort()
      if (session.current === current) session.current = null
    }
  }, [open, read])

  async function perform(entry: ExperienceEntry, action: Action) {
    const current = session.current
    if (!current || owner.current === current || disabled) return
    owner.current = current
    setBusy(true)
    try {
      const started = clock()
      if (action === 'revoke') {
        const confirmed = await confirm(t('learningP4.revokeConfirm'), { confirmText: t('learningP4.revoke'), danger: true })
        if (!confirmed || current.signal.aborted) return
      }
      const modelId = action === 'extract' ? useLLMStore.getState().getModelForPurpose('summarize') : null
      if (action === 'extract' && !modelId) {
        toast.error(t('memoryLedger.modelRequired'))
        return
      }
      const saved = action === 'extract'
        ? await ipc.invoke('experience:extract', scope, entry.id, modelId!, fileToken)
        : await ipc.invoke('experience:decide', scope, entry.id, action, fileToken)
      if (!saved) throw new Error('experience-operation')
      if (current.signal.aborted) return
      toast.success(t('learningP4.experienceSaved'))
      renderLog('info', 'Save:Experience', t('learningP4.experienceSaved') + ' (' + Math.round(clock() - started) + ' ms)')
      await read(current)
    } catch {
      if (!current.signal.aborted) {
        renderLog('warn', 'Save:Experience', t('learningP4.experienceFailed'))
        toast.error(t('learningP4.experienceFailed'))
      }
    } finally {
      if (owner.current === current) owner.current = null
      if (!current.signal.aborted) setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => {
      if (next) { setView(undefined); setBusy(false) }
      setOpen(next)
    }}>
      <DialogTrigger asChild>
        <Button disabled={disabled} variant="outline"><Brain size={14} aria-hidden="true" />{title}</Button>
      </DialogTrigger>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t(scope === 'project' ? 'learningP4.projectHint' : 'learningP4.profileHint')}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[65vh] space-y-3 overflow-auto px-6 pb-5">
          {view === undefined && <p role="status" className="text-xs">{t('status.loading')}</p>}
          {view === null && <p role="alert" className="text-xs text-[var(--color-warning)]">{t('learningP4.loadFailed')}</p>}
          {view && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-[var(--color-text-muted)]">{t('learningP4.turns')
                  .replace('{completed}', String(view.completedTurns)).replace('{failed}', String(view.failedTurns))
                  .replace('{pending}', String(view.pending))}</p>
                <Button disabled={busy} onClick={() => { if (session.current) void read(session.current) }}>{t('action.refresh')}</Button>
              </div>
              {view.entries.length === 0 && <p className="text-xs">{t('learningP4.empty')}</p>}
              <ul className="space-y-2">
                {view.entries.map(entry => (
                  <li key={entry.id} className="space-y-2 rounded-lg border border-[var(--color-border)] px-3 py-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="min-w-0 break-words text-xs">{entry.action || t(receiptText[entry.outcome])}</p>
                      <span className="text-micro text-[var(--color-text-muted)]">{t(statusText[entry.status])}</span>
                    </div>
                    {entry.suggestion && <p className="break-words text-xs text-[var(--color-text-muted)]">{t('learningP4.suggestion').replace('{text}', () => entry.suggestion!)}</p>}
                    {entry.evidenceRefs.length + entry.counterEvidenceRefs.length > 0 && (
                      <Disclosure label={t('learningP4.evidence').replace('{support}', String(entry.evidenceRefs.length))
                        .replace('{oppose}', String(entry.counterEvidenceRefs.length))}>
                        <ul className="space-y-1 text-micro text-[var(--color-text-muted)]">
                          {[...entry.evidenceRefs.map(ref => ({ ref, opposed: false })), ...entry.counterEvidenceRefs.map(ref => ({ ref, opposed: true }))]
                            .map(({ ref, opposed }) => (
                              <li key={JSON.stringify([ref.sourceId, ref.messageId, ref.atMs, opposed])}>
                                {t(opposed ? 'learningP4.counterRef' : 'learningP4.sourceRef')} {formatLocaleDate(ref.atMs)} <code>{ref.messageId}</code>
                              </li>
                            ))}
                        </ul>
                      </Disclosure>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {entry.kind === 'preference' && entry.status === 'candidate' && entry.evidenceRefs.length > 0 && (
                        <Button disabled={busy || disabled} onClick={() => void perform(entry, 'activate')}>{t('learningP4.activate')}</Button>
                      )}
                      {entry.kind === 'preference' && ['candidate', 'active', 'disputed'].includes(entry.status) && (
                        <Button disabled={busy || disabled} onClick={() => void perform(entry, 'revoke')}>{t('learningP4.revoke')}</Button>
                      )}
                      {entry.canExtract && (
                        <Button disabled={busy || disabled} onClick={() => void perform(entry, 'extract')}>{t('learningP4.extract')}</Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
