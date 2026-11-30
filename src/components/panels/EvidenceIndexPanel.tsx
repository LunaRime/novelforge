import { useEffect, useRef, useState } from 'react'
import type { EvidenceIndexStatus, EvidenceRebuildStatus } from '../../shared/evidence-retrieval'
import { useTranslation } from '../../hooks/useTranslation'
import { ipc } from '../../services/ipc-client'
import { renderLog } from '../../services/render-logger'
import { Button } from '../ui/Button'
import { confirm } from '../ui/Confirm'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '../ui/Dialog'

type Props = { fileToken?: string; disabled?: boolean }

export default function EvidenceIndexPanel(props: Props) {
  return <EvidenceIndexControls key={props.fileToken ?? 'active-project'} {...props} />
}

function EvidenceIndexControls({ fileToken, disabled }: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<EvidenceIndexStatus>()
  const [starting, setStarting] = useState(false)
  const [notice, setNotice] = useState<EvidenceRebuildStatus>()
  const session = useRef<AbortController | null>(null)
  const ownedBuild = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!open) return
    const scope = new AbortController()
    session.current = scope
    let pending = false
    // 始终用当前会话读取状态，关窗或切作品时丢弃在途返回。
    const refresh = async () => {
      if (pending || scope.signal.aborted) return
      pending = true
      try {
        const view = await ipc.invoke('retrieval-v2:status', fileToken)
        if (!scope.signal.aborted) setStatus(view)
      } catch { if (!scope.signal.aborted) setStatus({ running: false }) }
      finally { pending = false }
    }
    void refresh()
    const timer = setInterval(() => { void refresh() }, 1_500)
    return () => { scope.abort(); session.current = null; clearInterval(timer) }
  }, [open, fileToken])

  const rebuild = async (mode: 'lexical' | 'semantic') => {
    const scope = session.current
    if (!scope || ownedBuild.current === scope || disabled || status?.running) return
    ownedBuild.current = scope
    setStarting(true)
    setNotice(undefined)
    try {
      if (mode === 'semantic' && !await confirm(t('evidence.semanticConfirm'), { title: t('evidence.buildSemantic') })) return
      if (scope.signal.aborted) return
      const result = await ipc.invoke('retrieval-v2:rebuild', mode, fileToken)
      if (!scope.signal.aborted) {
        setNotice(result)
        if (result === 'ready') renderLog('info', 'Save:EvidenceIndex', t('evidence.title'))
        const view = await ipc.invoke('retrieval-v2:status', fileToken)
        if (!scope.signal.aborted) setStatus(view)
      }
    } catch { if (!scope.signal.aborted) setNotice('unavailable') }
    finally {
      if (ownedBuild.current === scope) ownedBuild.current = null
      if (!scope.signal.aborted) setStarting(false)
    }
  }

  const running = Boolean(status?.running)
  const stale = status?.sourceWatermark !== undefined && status.sourceWatermark !== status.latestWatermark
  return <Dialog open={open} onOpenChange={next => {
    if (next) { setNotice(undefined); setStatus(undefined); setStarting(false) }
    else session.current?.abort()
    setOpen(next)
  }}>
    <DialogTrigger asChild><Button variant="ghost" size="sm" disabled={disabled}>{t('evidence.title')}</Button></DialogTrigger>
    <DialogContent className="flex max-w-lg flex-col gap-4 p-5" preventOutsideClose>
      <DialogHeader>
        <DialogTitle>{t('evidence.title')}</DialogTitle>
        <DialogDescription>{t('evidence.description')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2 text-sm" aria-live="polite">
        <p>{!status ? t('status.loading') : status.generationId
          ? t('evidence.ready').replace('{sources}', String(status.sourceCount ?? 0)).replace('{chunks}', String(status.chunkCount ?? 0))
          : t('evidence.notBuilt')}</p>
        {stale && <p className="text-[var(--color-text-muted)]">{t('evidence.stale')}</p>}
        {running && <p>{t('evidence.running')}</p>}
        {notice === 'cancelled' && <p>{t('evidence.cancelled')}</p>}
        {notice === 'model-unavailable' && <p>{t('evidence.modelUnavailable')}</p>}
        {notice === 'unavailable' && <p role="alert">{t('evidence.failed')}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={disabled || starting || running} onClick={() => void rebuild('lexical')}>{t('evidence.buildLexical')}</Button>
        <Button variant="outline" disabled={disabled || starting || running} onClick={() => void rebuild('semantic')}>{t('evidence.buildSemantic')}</Button>
        {running && <Button variant="ghost" onClick={() => void ipc.invoke('retrieval-v2:cancel', fileToken).catch(() => false)}>{t('action.cancel')}</Button>}
      </div>
    </DialogContent>
  </Dialog>
}
