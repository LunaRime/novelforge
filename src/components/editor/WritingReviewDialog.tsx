import { useEffect, useRef, useState } from 'react'
import { buildDraftReview, type WritingReview, type WritingReviewEvidence } from '../../core'
import { t as text } from '../../shared/locale'
import type { WritingFinalizationProof, WritingReviewAction, WritingReviewState } from '../../shared/writing-review-ipc'
import { useTranslation } from '../../hooks/useTranslation'
import { useLLMStore } from '../../stores/llm-store'
import { requestStreamText } from '../../services/llm/request-stream-text'
import { appendOutputLanguage } from '../../services/prompt-templates'
import { Button } from '../ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/Dialog'
import { Input } from '../ui/Input'
import { Disclosure } from '../ui/Disclosure'

type Props = {
  read(action: WritingReviewAction): Promise<WritingReviewState>
  evidence?: (signal: AbortSignal) => Promise<WritingReviewEvidence[]>
  onClose(): void
  onFinalize(proof: WritingFinalizationProof, content: string): Promise<unknown>
}

async function digest(body: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)))
  return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
}

async function reviewSavedWriting(
  state: WritingReviewState, signal: AbortSignal, evidence?: (signal: AbortSignal) => Promise<WritingReviewEvidence[]>,
): Promise<WritingReview> {
  const selectedModel = () => useLLMStore.getState().getModelForPurpose('review_chapter')
  const modelId = selectedModel()
  if (!modelId) throw new Error(text('error.noDefaultModel'))
  const reference = await evidence?.(signal) ?? []
  signal.throwIfAborted()
  return buildDraftReview({
    ...state.snapshot, reviewId: crypto.randomUUID(), modelId, evidence: reference, fingerprint: digest,
    isCurrent: () => !signal.aborted && selectedModel() === modelId,
    inspect: segment => requestStreamText({
      modelId, stream: true, temperature: 0.2, messages: [
        { role: 'system', content: appendOutputLanguage(text('writingReview.contract')) },
        { role: 'user', content: JSON.stringify({ previous: segment.previous, current: segment.text, evidence: reference }) },
      ],
    }, signal),
  })
}

export default function WritingReviewDialog({ read, onClose, onFinalize, evidence }: Props) {
  const { t } = useTranslation()
  const [state, setState] = useState<WritingReviewState>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(true)
  const [reason, setReason] = useState('')
  const [findingId, setFindingId] = useState<string>()
  const run = useRef<AbortController | null>(null)

  // 父组件在打开前绑定稿件和会话。重新选择稿件会重挂本弹窗。
  useEffect(() => {
    const controller = new AbortController()
    run.current = controller
    void read({ kind: 'read' }).then(value => {
      if (!controller.signal.aborted) setState(value)
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    }).finally(() => {
      if (!controller.signal.aborted) { run.current = null; setBusy(false) }
    })
    return () => {
      controller.abort()
      run.current?.abort()
    }
  }, [read])

  async function perform(task: (signal: AbortSignal) => Promise<WritingReviewState | void>) {
    if (run.current) return
    const current = new AbortController()
    run.current = current
    setBusy(true)
    setFailed(false)
    try {
      const updated = await task(current.signal)
      if (updated && !current.signal.aborted) setState(updated)
    } catch {
      if (!current.signal.aborted) setFailed(true)
    } finally {
      if (!current.signal.aborted && run.current === current) {
        run.current = null
        setBusy(false)
      }
    }
  }
  const report = state?.report

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="max-w-xl" preventOutsideClose>
        <DialogHeader>
          <DialogTitle>{t('writingReview.title')}</DialogTitle>
          <DialogDescription>{t('writingReview.description')}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[65vh] space-y-3 overflow-auto px-6 pb-5">
          {busy && <p role="status">{t('status.loading')}</p>}
          {failed && <p role="alert" className="text-xs text-[var(--color-error)]">{t('writingReview.failed')}</p>}
          {state && (
            <>
              <Disclosure label={t('writingReview.body')}>
                <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words text-xs">{state.snapshot.content}</pre>
              </Disclosure>
              {report && (
                <div className="space-y-2 text-xs">
                  <p>{t(report.status === 'ready' ? 'writingReview.ready'
                    : report.status === 'incomplete' ? 'writingReview.incomplete' : 'writingReview.needsAuthor')}</p>
                  <p>{t('writingReview.coverage').replace('{covered}', String(report.ranges.reduce((total, range) => total + range.end - range.start, 0)))
                    .replace('{total}', String(report.contentLength))}</p>
                  {report.findings.map(finding => (
                    <section key={finding.id} className="space-y-2 border-t border-[var(--color-border)] pt-2">
                      <p className="break-words">{finding.category} ({finding.start}–{finding.end})</p>
                      <blockquote className="break-words text-[var(--color-text-muted)]">{finding.quote}</blockquote>
                      {report.evidence.filter(hit => hit.chunkId === finding.evidenceId).map(hit => (
                        <Disclosure key={hit.chunkId} label={hit.title || hit.locator}>
                          <p className="break-words text-[var(--color-text-muted)]">{hit.locator} [{hit.offsetStart}–{hit.offsetEnd}]</p>
                          <blockquote className="break-words">{hit.text}</blockquote>
                        </Disclosure>
                      ))}
                      <p className="break-words">{finding.description}</p>
                      {finding.disposition && <p className="break-words">{finding.disposition.reason}</p>}
                      {finding.severity === 'blocking' && !finding.disposition && (
                        findingId === finding.id ? (
                          <div className="flex flex-wrap gap-2">
                            <Input aria-label={t('writingReview.reason')} value={reason} maxLength={1000} onChange={event => setReason(event.target.value)} />
                            <Button disabled={busy || !reason.trim()} onClick={() => void perform(async () => {
                              const saved = await read({ kind: 'dispose', reportId: report.id, findingId: finding.id, reason })
                              setFindingId(undefined)
                              setReason('')
                              return saved
                            })}>{t('action.save')}</Button>
                          </div>
                        ) : (
                          <Button variant="outline" disabled={busy} onClick={() => { setFindingId(finding.id); setReason('') }}>
                            {t('writingReview.intentional')}
                          </Button>
                        )
                      )}
                    </section>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={busy} onClick={() => void perform(async signal => {
                  const review = await reviewSavedWriting(state, signal, evidence)
                  signal.throwIfAborted()
                  return read({ kind: 'report', report: review })
                })}>{t('writingReview.run')}</Button>
                {report?.status !== 'ready' && (
                  <Button variant="outline" disabled={busy || !!report?.findings.some(f => f.severity === 'blocking' && !f.disposition)}
                    onClick={() => void perform(() => read({ kind: 'manual', revision: state.snapshot.target.revision,
                      evidenceHash: state.snapshot.evidenceHash }))}>{t('writingReview.manual')}</Button>
                )}
                {report?.status === 'ready' && !state.authorizationId && (
                  <Button disabled={busy} onClick={() => void perform(() => read({ kind: 'authorize', reportId: report.id,
                    revision: state.snapshot.target.revision }))}>{t('writingReview.authorize')}</Button>
                )}
                {report && state.authorizationId && (
                  <>
                    <Button variant="outline" disabled={busy} onClick={() => void perform(() =>
                      read({ kind: 'revoke', authorizationId: state.authorizationId! }))}>{t('writingReview.revoke')}</Button>
                    <Button disabled={busy} onClick={() => void perform(async () => {
                      await onFinalize({ reportId: report.id, authorizationId: state.authorizationId! }, state.snapshot.content)
                      onClose()
                    })}>{t('dialog.confirmFinalize')}</Button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
