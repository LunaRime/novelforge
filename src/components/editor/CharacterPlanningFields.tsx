import { useId } from 'react'
import { useTranslation } from '../../hooks/useTranslation'
import { MAX_CHARACTER_PLAN_DETAIL, type CharacterIntent, type CharacterIntentStatus, type CharacterPlanning } from '../../shared/character-planning'
import { useCharacterStore } from '../../stores/character-store'
import { Label } from '../ui/Label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/Select'
import { Textarea } from '../ui/Textarea'

const statusLabels = {
  undecided: 'characterPlanning.undecided',
  none: 'characterPlanning.none',
  planned: 'characterPlanning.planned',
} as const
const statuses = ['undecided', 'none', 'planned'] as const
const undecided: CharacterIntent = { status: 'undecided' }

export function CharacterIntentSummary({ intent }: { intent?: CharacterIntent }) {
  const { t } = useTranslation()
  const value = intent ?? undecided
  return (
    <div className="space-y-1 text-sm text-[var(--color-text-secondary)]">
      <p>{t(statusLabels[value.status])}</p>
      {value.status === 'planned' && value.detail && <p className="whitespace-pre-wrap break-words">{value.detail}</p>}
    </div>
  )
}

function IntentField({ label, value, onChange }: {
  label: string
  value: CharacterIntent
  onChange: (intent: CharacterIntent) => void
}) {
  const { t } = useTranslation()
  const fieldId = useId()
  return (
    <div className="space-y-2">
      <Label htmlFor={fieldId}>{label}</Label>
      <Select value={value.status} onValueChange={(status: CharacterIntentStatus) => onChange({ status })}>
        <SelectTrigger id={fieldId}><SelectValue /></SelectTrigger>
        <SelectContent>
          {statuses.map(status => <SelectItem key={status} value={status}>{t(statusLabels[status])}</SelectItem>)}
        </SelectContent>
      </Select>
      {value.status === 'planned' && (
        <Textarea aria-label={t('characterPlanning.detailFor').replace('{name}', () => label)} rows={2}
          placeholder={t('characterPlanning.detailPlaceholder')} maxLength={MAX_CHARACTER_PLAN_DETAIL}
          value={value.detail ?? ''} onChange={event => onChange({ status: 'planned', detail: event.target.value })} />
      )}
    </div>
  )
}

export default function CharacterPlanningFields({ value, onChange }: {
  value: CharacterPlanning
  onChange: (planning: CharacterPlanning) => void
}) {
  const { t } = useTranslation()
  const characters = useCharacterStore(state => state.characters)
  const protagonists = characters.flatMap(({ role, uid, name }) => role === 'protagonist' && uid ? [{ uid, name }] : [])
  return (
    <div className="space-y-4">
      <IntentField label={t('characterPlanning.antagonist')} value={value.antagonist}
        onChange={antagonist => onChange({ ...value, antagonist })} />
      <IntentField label={t('characterPlanning.romance')} value={value.romance}
        onChange={romance => onChange({ ...value, romance })} />
      {protagonists.map(({ uid: characterUid, name }) => {
        const label = t('characterPlanning.protagonistRomance').replace('{name}', () => name)
        const existing = value.protagonistRomances.find(intent => intent.characterUid === characterUid)
        return <IntentField key={characterUid} label={label} value={existing ?? undecided} onChange={intent => {
          // 仅替换当前主角。改名与其他人物的规划都不受影响。
          const others = value.protagonistRomances.filter(row => row.characterUid !== characterUid)
          onChange({ ...value, protagonistRomances: [...others, { characterUid, ...intent }] })
        }} />
      })}
    </div>
  )
}
