import { beforeEach, expect, it, vi } from 'vitest'

const { calls, restore, hydrate, project, invoke } = vi.hoisted(() => ({
  calls: [] as string[],
  restore: vi.fn(async () => null),
  hydrate: vi.fn(async () => {}),
  project: { currentProject: { path: 'project-a' }, projectSession: 1 },
  invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
}))
vi.mock('../shared/event-bus', () => ({ globalEventBus: { emit: () => { calls.push('event') } } }))
vi.mock('../stores/project-store', () => ({ useProjectStore: { getState: () => project } }))
vi.mock('../stores/character-store', () => ({ useCharacterStore: { getState: () => ({ load: async () => { calls.push('characters') } }) } }))
vi.mock('../stores/draft-store', () => ({ useDraftStore: { getState: () => ({ loadAllDrafts: async () => { calls.push('drafts') } }) } }))
vi.mock('../stores/workflow-store', () => ({ useWorkflowStore: { getState: () => ({ restoreCheckpoint: restore, hydrateInterruptedOutputs: hydrate }) } }))
vi.mock('./ipc-client', () => ({ ipc: { invoke } }))

import { onProjectOpened } from './project-service'

beforeEach(() => { calls.length = 0; restore.mockReset().mockResolvedValue(null); hydrate.mockReset().mockResolvedValue(undefined); invoke.mockReset().mockResolvedValue(undefined) })

it('自动打开作品时先确认渲染层和配置，再发送项目健康回执', async () => {
  let releaseConfig!: () => void
  const configReady = new Promise<void>(resolve => { releaseConfig = resolve })
  const order: string[] = []
  invoke.mockImplementation(async (...args: unknown[]) => {
    const channel = String(args[0])
    if (channel === 'config:get') await configReady
    if (channel.startsWith('update:') || channel === 'config:get') order.push(channel)
    return { acknowledged: true }
  })
  await onProjectOpened()
  expect(invoke).not.toHaveBeenCalledWith('update:project-ready', 'project-a')
  releaseConfig()
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('update:project-ready', 'project-a'))
  expect(order).toEqual(['config:get', 'update:renderer-ready', 'update:project-ready'])
})

it('项目数据加载后恢复工作流并等待输出续读', async () => {
  restore.mockImplementation(async () => { calls.push('restore'); return null })
  hydrate.mockImplementation(async () => { calls.push('hydrate') })
  await onProjectOpened()
  expect(calls.indexOf('restore')).toBeGreaterThan(calls.indexOf('characters'))
  expect(calls.indexOf('restore')).toBeGreaterThan(calls.indexOf('drafts'))
  expect(calls.slice(-2)).toEqual(['restore', 'hydrate'])
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('update:project-ready', 'project-a'))
})

it('工作流恢复失败不使已打开的作品报错', async () => {
  restore.mockRejectedValue(new Error('checkpoint unavailable'))
  await expect(onProjectOpened()).resolves.toBeUndefined()
  expect(hydrate).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalledWith('update:project-ready', 'project-a')
})
