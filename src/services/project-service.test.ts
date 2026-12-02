import { beforeEach, expect, it, vi } from 'vitest'

const { calls, restore, hydrate, project, invoke } = vi.hoisted(() => ({
  calls: [] as string[],
  restore: vi.fn(async () => null),
  hydrate: vi.fn(async () => {}),
  project: { currentProject: { path: 'project-a' }, projectSession: 1 },
  invoke: vi.fn(async () => undefined),
}))
vi.mock('../shared/event-bus', () => ({ globalEventBus: { emit: () => { calls.push('event') } } }))
vi.mock('../stores/project-store', () => ({ useProjectStore: { getState: () => project } }))
vi.mock('../stores/character-store', () => ({ useCharacterStore: { getState: () => ({ load: async () => { calls.push('characters') } }) } }))
vi.mock('../stores/draft-store', () => ({ useDraftStore: { getState: () => ({ loadAllDrafts: async () => { calls.push('drafts') } }) } }))
vi.mock('../stores/workflow-store', () => ({ useWorkflowStore: { getState: () => ({ restoreCheckpoint: restore, hydrateInterruptedOutputs: hydrate }) } }))
vi.mock('./ipc-client', () => ({ ipc: { invoke } }))

import { onProjectOpened } from './project-service'

beforeEach(() => { calls.length = 0; restore.mockReset().mockResolvedValue(null); hydrate.mockReset().mockResolvedValue(undefined); invoke.mockClear() })

it('项目数据加载后恢复工作流并等待输出续读', async () => {
  restore.mockImplementation(async () => { calls.push('restore'); return null })
  hydrate.mockImplementation(async () => { calls.push('hydrate') })
  await onProjectOpened()
  expect(calls.indexOf('restore')).toBeGreaterThan(calls.indexOf('characters'))
  expect(calls.indexOf('restore')).toBeGreaterThan(calls.indexOf('drafts'))
  expect(calls.slice(-2)).toEqual(['restore', 'hydrate'])
  expect(invoke).toHaveBeenCalledWith('update:project-ready', 'project-a')
})

it('工作流恢复失败不使已打开的作品报错', async () => {
  restore.mockRejectedValue(new Error('checkpoint unavailable'))
  await expect(onProjectOpened()).resolves.toBeUndefined()
  expect(hydrate).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalledWith('update:project-ready', 'project-a')
})
