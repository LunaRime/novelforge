import type { ProjectData } from '../../shared/ipc-channels'
import { projectChapterCharacterRules, type ChapterCharacterRules } from '../../shared/character-planning'
import { t } from '../../shared/locale'
import { ipc } from '../ipc-client'

type ProjectScope = Pick<ProjectData, 'path' | 'writeToken' | 'characterPlanning'>

/** 只公开否定约束。待定和已有计划的内容仍留在作者设置。 */
export function chapterCharacterConstraints(project: ProjectScope, chapterNames: readonly string[] = [],
  cards: readonly { name: string; uid?: string }[] = []): string {
  const plan = project.characterPlanning
  return plan ? formatChapterCharacterRules(projectChapterCharacterRules(plan, chapterNames, cards)) : ''
}

export function formatChapterCharacterRules(rules?: ChapterCharacterRules): string {
  if (!rules) return ''
  const constraints = []
  if (rules.noFinalAntagonist) constraints.push(t('characterPlanning.noFinalAntagonist'))
  if (rules.noNovelRomance) constraints.push(t('characterPlanning.noNovelRomance'))
  for (const name of rules.noRomanceFor) constraints.push(t('characterPlanning.noCharacterRomance').replace('{name}', () => name))
  return constraints.join('\n')
}

/** 目标章的上界由调用方确定；分支身份不确定时不读取主线证据。 */
export async function readChapterCharacterContext(
  project: ProjectScope, chapterNumber: number,
  options: { characterName?: string; alternateDraft?: boolean; povEntityId?: string } = {},
  invoke: typeof ipc.invoke = (...args) => ipc.invoke(...args),
): Promise<string> {
  if (options.alternateDraft || !project.writeToken || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1) return ''
  const context = await invoke('memory-v2:context', chapterNumber - 1, undefined, {
    projectPath: project.path, writeToken: project.writeToken,
    characterName: options.characterName, povEntityId: options.povEntityId,
  }).catch(() => null)
  return typeof context === 'string' ? context : ''
}
