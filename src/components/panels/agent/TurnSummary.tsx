import { useState } from 'react'
import { useTranslation } from '../../../hooks/useTranslation'
import { formatText } from '../../../shared/locale'
import type { TurnReceipt } from '../../../services/agent/turn'
import { useAgentStore } from '../../../stores/agent-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'

function WorkflowResult({ id }: { id: string }) {
  const { t } = useTranslation()
  // 只订阅原任务的状态，避免为查询进度反复调用模型。
  const status = useWorkflowStore(s => (s.activeRuns.find(r => r.id === id) ?? s.history.find(r => r.id === id))?.status)
  return <div>{t(status === 'completed' ? 'turn.runComplete' : status === 'failed' ? 'turn.toolError'
    : status === 'paused' || status === 'waiting' ? 'turn.waitingAuthor' : 'turn.waitingTask')} · {id}</div>
}

export function TurnSummary({ turn, messageId }: { turn: TurnReceipt; messageId: string }) {
  const { t } = useTranslation()
  const [extra, setExtra] = useState('')
  const canResume = useAgentStore(s => {
    if (s.generating || !['paused', 'budget'].includes(turn.reason)) return false
    const conv = s.getActiveConversation()
    const user = conv?.messages.find(m => m.id === turn.requestId && m.role === 'user')
    return !!user && !user.images?.length && !user.content.trimStart().startsWith('/') && conv?.messages.at(-1)?.id === messageId
  })
  if (!Array.isArray(turn.evidence) || !Array.isArray(turn.runIds)) return null
  const exhausted = turn.remaining === 0
  return <div className="my-2 break-words text-xs text-muted-foreground">
    <details>
      <summary className="cursor-pointer">{t(`turn.${turn.goal}`)} · {t(`turn.${turn.reason}`)}</summary>
      <div>{formatText('turn.stats', { steps: turn.steps, ok: turn.successful, failed: turn.failed, repairs: turn.repairs })}</div>
      <div>{t('turn.operation')} · {[...turn.evidence, turn.operation].filter(Boolean).join(', ') || turn.requestId}</div>
    </details>
    {turn.reason === 'waitingTask' && [...new Set(turn.runIds)].filter(id => typeof id === 'string').map(id => <WorkflowResult key={id} id={id} />)}
    {canResume && <div className="flex flex-wrap items-center gap-2">
      {exhausted && <Input inputMode="numeric" aria-label={t('turn.extra')} placeholder={t('turn.extra')}
        value={extra} onChange={e => setExtra(e.target.value)} />}
      <Button disabled={exhausted && (!/^[1-9]\d*$/.test(extra) || !Number.isSafeInteger(turn.steps + Number(extra)))}
        onClick={() => void useAgentStore.getState().sendMessage('', undefined, { messageId, extra: exhausted ? Number(extra) : 0 })}>
        {t('turn.resume')}
      </Button>
    </div>}
  </div>
}
