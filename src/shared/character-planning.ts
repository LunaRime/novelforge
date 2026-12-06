export type CharacterIntentStatus = 'undecided' | 'none' | 'planned'

export interface CharacterIntent {
  status: CharacterIntentStatus
  detail?: string
}

/** 作者规划单独存放，避免随普通小说配置进入写作提示。 */
export interface CharacterPlanning {
  version: 1
  antagonist: CharacterIntent
  romance: CharacterIntent
  protagonistRomances: Array<CharacterIntent & { characterUid: string }>
}

export const MAX_CHARACTER_PLAN_DETAIL = 2000
export const CHARACTER_PLANNING_ARCHIVE_KEY = 'character_planning'
const MAX_PROTAGONIST_PLANS = 500

export const EMPTY_CHARACTER_PLANNING: CharacterPlanning = {
  version: 1,
  antagonist: { status: 'undecided' },
  romance: { status: 'undecided' },
  protagonistRomances: [],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isCharacterUid(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}

function readIntent(value: unknown): CharacterIntent | undefined {
  if (!isRecord(value)) return undefined
  const { status, detail } = value
  if (status === 'undecided' || status === 'none') return { status }
  if (status !== 'planned') return undefined
  if (detail === undefined) return { status }
  if (typeof detail !== 'string' || detail.length > MAX_CHARACTER_PLAN_DETAIL) return undefined
  return { status, detail }
}

/** 校验 IPC 和旧库数据，只保留已知字段。未命名的计划也可独立存在。 */
export function parseCharacterPlanning(value: unknown): CharacterPlanning | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  const antagonist = readIntent(value.antagonist)
  const romance = readIntent(value.romance)
  const rows: unknown = value.protagonistRomances
  if (!antagonist || !romance || !Array.isArray(rows) || rows.length > MAX_PROTAGONIST_PLANS) return undefined

  const seen = new Set<string>()
  const protagonistRomances: CharacterPlanning['protagonistRomances'] = []
  for (const row of rows as unknown[]) {
    if (!isRecord(row)) return undefined
    const { characterUid } = row
    const intent = readIntent(row)
    if (!intent || !isCharacterUid(characterUid) || seen.has(characterUid)) return undefined
    seen.add(characterUid)
    protagonistRomances.push({ characterUid, ...intent })
  }
  return { version: 1, antagonist, romance, protagonistRomances }
}

export function parseStoredCharacterPlanning(body: unknown): CharacterPlanning | undefined {
  if (typeof body !== 'string' || body.length > 6_500_000) return undefined
  try { return parseCharacterPlanning(JSON.parse(body)) } catch { return undefined }
}

export interface ChapterCharacterRules {
  noFinalAntagonist: boolean
  noNovelRomance: boolean
  noRomanceFor: string[]
}

/** 对模型公开明确的否定项，已有计划和说明仍由作者保管。 */
export function projectChapterCharacterRules(plan: CharacterPlanning, names: readonly string[],
  cards: readonly { name: string; uid?: string }[]): ChapterCharacterRules {
  const noNovelRomance = plan.romance.status === 'none'
  const noRomanceFor: string[] = []
  if (!noNovelRomance) {
    const noRomance = new Set(plan.protagonistRomances.filter(row => row.status === 'none').map(row => row.characterUid))
    // 只对本章点名且身份唯一的人物输出约束，避免列出尚未出场的主角。
    for (const name of new Set(names)) {
      const matches = cards.filter(card => card.name === name)
      if (matches.length === 1 && matches[0].uid && noRomance.has(matches[0].uid)) noRomanceFor.push(name)
    }
  }
  return { noFinalAntagonist: plan.antagonist.status === 'none', noNovelRomance, noRomanceFor }
}
