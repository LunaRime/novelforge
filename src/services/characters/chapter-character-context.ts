import type { ProjectData } from '../../shared/ipc-channels'
import { t } from '../../shared/locale'
import { ipc } from '../ipc-client'

type ProjectScope = Pick<ProjectData, 'path' | 'writeToken' | 'characterPlanning'>

/** 只公开否定约束。待定和已有计划的内容仍留在作者设置。 */
export function chapterCharacterConstraints(project: ProjectScope, chapterNames: readonly string[] = [],
  cards: readonly { name: string; uid?: string }[] = []): string {
  const plan = project.characterPlanning
  if (!plan) return ''
  const constraints = []
  if (plan.antagonist.status === 'none') constraints.push(t('characterPlanning.noFinalAntagonist'))
  if (plan.romance.status === 'none') constraints.push(t('characterPlanning.noNovelRomance'))
  else {
    const noRomance = new Set(plan.protagonistRomances.filter(row => row.status === 'none').map(row => row.characterUid))
    // 只对本章点名且身份唯一的人物输出约束，避免列出尚未出场的主角。
    for (const name of new Set(chapterNames)) {
      const matches = cards.filter(card => card.name === name)
      if (matches.length === 1 && matches[0].uid && noRomance.has(matches[0].uid)) {
        constraints.push(t('characterPlanning.noCharacterRomance').replace('{name}', () => name))
      }
    }
  }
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
