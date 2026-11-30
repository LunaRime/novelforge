import { useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { Button } from '../ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog'
import { Input } from '../ui/Input'

export interface BookWritingSelection {
  start: number
  end: number
  maxCalls: number
  maxCostUsd?: number
}

export default function BookWritingDialog({ automatic, lastChapter, onClose, onStart }: {
  automatic: boolean
  lastChapter: number
  onClose(): void
  onStart(selection: BookWritingSelection): Promise<boolean>
}) {
  const { t } = useTranslation()
  const [first, setFirst] = useState('1')
  const [last, setLast] = useState(String(Math.min(lastChapter, 100)))
  const [callLimit, setCallLimit] = useState('')
  const [spendingLimit, setSpendingLimit] = useState('')
  const [pending, setPending] = useState(false)
  const start = Number(first)
  const end = Number(last)
  const maxCalls = callLimit === '' ? 12 * (end - start + 1) : Number(callLimit)
  const maxCostUsd = spendingLimit === '' ? undefined : Number(spendingLimit)
  const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1
    && end >= start && end <= lastChapter && end - start < 100
    && Number.isSafeInteger(maxCalls) && maxCalls > 0 && maxCalls <= 3000
    && (maxCostUsd === undefined || Number.isFinite(maxCostUsd) && maxCostUsd >= 0 && maxCostUsd <= 1000)

  async function submit() {
    if (!valid || pending) return
    setPending(true)
    try {
      if (await onStart({ start, end, maxCalls, maxCostUsd })) onClose()
    } finally { setPending(false) }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogContent preventOutsideClose>
        <DialogHeader>
          <DialogTitle>{t(automatic ? 'writingReview.bookAuto' : 'chapter.bookPipeline')}</DialogTitle>
          <DialogDescription>{t(automatic ? 'writingReview.bookAutomaticDescription' : 'writingReview.bookSupervisedDescription')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={event => { event.preventDefault(); void submit() }}>
          <div className="grid grid-cols-2 gap-3 px-6">
            <label className="space-y-1 text-sm">{t('writingReview.firstChapter')}
              <Input type="number" min={1} max={lastChapter} value={first} disabled={pending} onChange={event => setFirst(event.target.value)} />
            </label>
            <label className="space-y-1 text-sm">{t('writingReview.lastChapter')}
              <Input type="number" min={start || 1} max={lastChapter} value={last} disabled={pending} onChange={event => setLast(event.target.value)} />
            </label>
            <label className="space-y-1 text-sm">{t('writingReview.callLimit')}
              <Input type="number" min={1} max={3000} placeholder={String(Math.max(1, (end - start + 1) * 12))} value={callLimit} disabled={pending} onChange={event => setCallLimit(event.target.value)} />
            </label>
            <label className="space-y-1 text-sm">{t('writingReview.spendingLimit')}
              <Input type="number" min={0} max={1000} step="0.000001" value={spendingLimit} disabled={pending} onChange={event => setSpendingLimit(event.target.value)} />
            </label>
            <p className="col-span-2 text-xs text-[var(--color-text-muted)]">{t('writingReview.budgetDescription')}</p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>{t('action.cancel')}</Button>
            <Button type="submit" disabled={pending || !valid}>{t(automatic ? 'writingReview.authorizeAndStart' : 'writingReview.startBook')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
