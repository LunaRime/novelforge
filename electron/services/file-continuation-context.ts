import { fileRevision, type ChapterIndexDatabase } from '../../src/core'
import { CHARACTER_PLANNING_ARCHIVE_KEY, parseStoredCharacterPlanning, projectChapterCharacterRules } from '../../src/shared/character-planning'

const settingFields = {
  genre: 'genre', subGenre: 'sub_genre', narrativePov: 'narrative_pov', globalGuidance: 'global_guidance',
  coreOutline: 'core_outline', worldSetting: 'world_setting', protagonistProfile: 'protagonist_profile', writingStyle: 'writing_style',
}
const blueprintFields = {
  title: 'title', role: 'role', purpose: 'purpose', keyEvents: 'key_events', characters: 'characters',
  suspenseHook: 'suspense_hook', userGuidance: 'user_guidance',
}

function readFields(db: ChapterIndexDatabase, table: 'project_core' | 'blueprints', key: 'id' | 'chapter_number',
  value: string | number, fields: Record<string, string>): Record<string, string> {
  const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name))
  const available = Object.entries(fields).filter(([, column]) => existing.has(column))
  if (!existing.has(key) || !available.length) return {}

  // 只选择白名单中已有的列，不读取旧库缺省字段、蓝图笔记或其他章节。
  const projection = available.map(([field, column]) => `substr(${column}, 1, 2000) AS ${field}`).join(', ')
  const [row, duplicate] = db.prepare(`SELECT ${projection} FROM ${table} WHERE ${key} = ? LIMIT 2`).all(value) as Array<Record<string, unknown>>
  if (duplicate) throw new Error('Duplicate continuation context row')
  return Object.fromEntries(Object.entries(row ?? {}).flatMap(([field, text]) =>
    typeof text === 'string' && text.trim() ? [[field, text.trim()]] : []))
}

/** 调用方持有 SQLite 读快照或写事务，确保设定和蓝图使用同一批数据。 */
export function readFileContinuationContext(db: ChapterIndexDatabase, number: number) {
  const settings = readFields(db, 'project_core', 'id', 'main', settingFields)
  const blueprint = readFields(db, 'blueprints', 'chapter_number', number, blueprintFields)
  const archive = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_archives'").all()
  const [stored] = archive.length
    ? db.prepare("SELECT body FROM project_archives WHERE project_id='main' AND field_key=? LIMIT 1").all(CHARACTER_PLANNING_ARCHIVE_KEY) as { body: unknown }[]
    : []
  const planning = parseStoredCharacterPlanning(stored?.body)
  if (!planning) return { settings, blueprint, contextRevision: fileRevision(JSON.stringify([number, settings, blueprint])) }

  // 作者规划启用后，不把保留库中的全书大纲和完整人物档案交给续写模型。
  delete settings.coreOutline
  delete settings.protagonistProfile
  let names: string[] = []
  if (blueprint.characters) try {
    const value: unknown = JSON.parse(blueprint.characters)
    if (Array.isArray(value)) names = value.filter((name): name is string => typeof name === 'string')
  } catch { /* 老蓝图可能不是 JSON 列表，不能据此推断人物身份。 */ }
  const cards = names.length && db.prepare("SELECT 1 FROM pragma_table_info('characters') WHERE name='uid'").all().length
    ? db.prepare("SELECT name, uid FROM characters WHERE name IN (SELECT value FROM json_each(?))").all(JSON.stringify(names)) as { name: string; uid?: string }[]
    : []
  const characterRules = projectChapterCharacterRules(planning, names, cards)
  // 人物身份变更也会改变当章约束，提交时用同一投影复核生成依据。
  return { settings, blueprint, characterRules,
    contextRevision: fileRevision(JSON.stringify([number, settings, blueprint, characterRules, planning])) }
}
