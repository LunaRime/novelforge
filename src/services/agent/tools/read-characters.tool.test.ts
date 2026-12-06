import { expect, it, vi } from 'vitest'
import { createReadCharactersTool } from './read-characters.tool'
import type { AgentRuntimePorts } from '../runtime-ports'
import type { ProjectData } from '../../../shared/ipc-channels'
import { t } from '../../../shared/locale'

const project = {
  id: 'book', path: '/book', writeToken: 'scope',
  characterPlanning: { version: 1, antagonist: { status: 'planned', detail: '私下的终局身份' },
    romance: { status: 'none' }, protagonistRomances: [] },
} satisfies Pick<ProjectData, 'id' | 'path' | 'writeToken' | 'characterPlanning'>

function toolFor(invoke: ReturnType<typeof vi.fn>, activeDraft?: { docId: number; chapterNumber: number }) {
  return createReadCharactersTool({
    io: { invoke },
    project: { current: () => project, session: () => 1 },
    editor: { snapshot: () => activeDraft
      ? { tabs: [{ id: 'tab', ...activeDraft }], activeTabId: 'tab' }
      : { tabs: [], activeTabId: null } },
  } as unknown as AgentRuntimePorts)
}

it('有目标章时只请求正式角色证据，不读取原始人物卡或作者计划详情', async () => {
  const invoke = vi.fn().mockResolvedValue('已核验：此时为同伴')
  const result = await toolFor(invoke).execute({ chapter_number: 3, character_name: '向导' })
  expect(result).toMatchObject({ success: true })
  expect(result.content).toContain('已核验：此时为同伴')
  expect(result.content).toContain(t('characterPlanning.noNovelRomance'))
  expect(result.content).not.toContain('私下的终局身份')
  expect(invoke).toHaveBeenCalledExactlyOnceWith('memory-v2:context', 2, undefined, {
    projectPath: '/book', writeToken: 'scope', characterName: '向导', povEntityId: undefined,
  })
})

it('作用于当前废稿分支时保留作者约束，隔离主线证据', async () => {
  const invoke = vi.fn().mockResolvedValue({ id: 42, chapterNumber: 3, branchId: 7 })
  const result = await toolFor(invoke, { docId: 42, chapterNumber: 3 }).execute({})
  expect(result).toMatchObject({ success: true, content: t('characterPlanning.noNovelRomance') })
  expect(invoke).toHaveBeenCalledExactlyOnceWith('db:draft-get-full', 42)
})
