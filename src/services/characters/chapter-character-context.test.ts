import { expect, it, vi } from 'vitest'
import { chapterCharacterConstraints, readChapterCharacterContext } from './chapter-character-context'
import type { ProjectData } from '../../shared/ipc-channels'
import { t } from '../../shared/locale'

const project = {
  path: '/book', writeToken: 'write-token',
  characterPlanning: {
    version: 1, antagonist: { status: 'undecided' }, romance: { status: 'planned', detail: '后文隐藏计划' },
    protagonistRomances: [{ characterUid: 'lin', status: 'none' }, { characterUid: 'zhou', status: 'planned', detail: '第三卷才出现' }],
  },
} satisfies Pick<ProjectData, 'path' | 'writeToken' | 'characterPlanning'>

it('只公开本章已点名且身份明确的人物的无 CP 约束', () => {
  const cards = [{ name: '林昭', uid: 'lin' }, { name: '周辞', uid: 'zhou' }]
  expect(chapterCharacterConstraints(project, ['林昭', '周辞'], cards)).toBe(t('characterPlanning.noCharacterRomance').replace('{name}', '林昭'))
  expect(chapterCharacterConstraints(project, ['林昭'], [...cards, { name: '林昭', uid: 'other' }])).toBe('')
  expect(chapterCharacterConstraints(project, ['周辞'], cards)).toBe('')
})

it('拒绝把主线角色证据送给草稿分支，目标章只请求此前水位', async () => {
  const invoke = vi.fn().mockResolvedValue('同伴证据')
  await expect(readChapterCharacterContext(project, 7, { alternateDraft: true }, invoke)).resolves.toBe('')
  expect(invoke).not.toHaveBeenCalled()
  await expect(readChapterCharacterContext(project, 7, { characterName: '向导' }, invoke)).resolves.toBe('同伴证据')
  expect(invoke).toHaveBeenCalledWith('memory-v2:context', 6, undefined, {
    projectPath: '/book', writeToken: 'write-token', characterName: '向导', povEntityId: undefined,
  })
})
