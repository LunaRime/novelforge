import { useAgentStore } from '../../../stores/agent-store'
import { useTranslation } from '../../../hooks/useTranslation'
import { Button } from '../../ui/Button'

const stageLabel = {
  queued: 'ccr.commandQueued',
  running: 'ccr.commandWorking',
  saving: 'ccr.commandSaving',
} as const

export default function ManualCompactionCard({ conversationId }: { conversationId: string }) {
  const view = useAgentStore(state => state.manualCompaction?.conversationId === conversationId ? state.manualCompaction : null)
  const apply = useAgentStore(state => state.applyManualCompaction)
  const cancel = useAgentStore(state => state.cancelManualCompaction)
  const generating = useAgentStore(state => state.generating)
  const { t } = useTranslation()
  if (!view) return null

  const frame = 'mx-2 my-2 min-w-0 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-hover)] px-3 py-2 text-xs'
  if (view.stage === 'notice' || view.stage === 'error') {
    return (
      <div className={frame}>
        <p role={view.stage === 'error' ? 'alert' : 'status'} className="break-words">{view.message}</p>
        <Button type="button" size="sm" variant="outline" onClick={cancel}>{t('dialog.close')}</Button>
      </div>
    )
  }
  if (view.stage !== 'preview') {
    return (
      <div className={frame}>
        <p role="status">{t(stageLabel[view.stage])}</p>
        {view.stage !== 'saving' && <Button type="button" size="sm" variant="outline" onClick={cancel}>{t('common.cancel')}</Button>}
      </div>
    )
  }

  const { details } = view
  const price = details.cost === null ? null : `$${details.cost.toFixed(4)}`
  return (
    <section className={frame} aria-label={t('ccr.commandPreview')}>
      <h3 className="font-medium">{t('ccr.commandPreview')}</h3>
      <p className="text-[var(--color-text-secondary)]">
        {t('ccr.commandPreviewTokens')
          .replace('{count}', String(details.count)).replace('{before}', String(details.before)).replace('{after}', String(details.after))}
      </p>
      <p className="text-[var(--color-text-muted)]">
        {price === null ? t('ccr.commandUnpriced') : t('ccr.commandPreviewCost').replace('{cost}', () => price)}
      </p>
      {details.missing.length > 0 && (
        <div>
          <p>{t('ccr.commandPreviewMissing').replace('{count}', String(details.missing.length))}</p>
          <ul className="max-h-28 list-disc overflow-y-auto ps-4">
            {details.missing.map(item => <li key={item} className="break-words">{item}</li>)}
          </ul>
        </div>
      )}
      {details.blockingError && <p role="alert" className="text-[var(--color-warning)]">{details.blockingError}</p>}
      <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words">{details.summary}</div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={generating || Boolean(details.blockingError)} onClick={() => void apply()}>
          {t('ccr.commandApply')}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={cancel}>{t('common.cancel')}</Button>
      </div>
    </section>
  )
}
