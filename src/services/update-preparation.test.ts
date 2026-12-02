// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { saveDraftContent, listeners, send, freeze, release, waitForWrites, prepareWorkflow } = vi.hoisted(() => ({
  saveDraftContent: vi.fn(),
  listeners: new Map<string, (value?: { requestId: string }) => void>(),
  send: vi.fn(), freeze: vi.fn(() => true), release: vi.fn(),
  waitForWrites: vi.fn(() => Promise.resolve(true)),
  prepareWorkflow: vi.fn(() => Promise.resolve(true)),
}))
vi.mock('./draft-index', () => ({ saveDraftContent }))
vi.mock('../stores/workflow-store', async importOriginal => ({
  ...(await importOriginal<typeof import('../stores/workflow-store')>()),
  prepareWorkflowCheckpointForUpdate: prepareWorkflow,
}))
vi.mock('./ipc-client', () => ({ ipc: {
  on: (channel: string, callback: (value?: { requestId: string }) => void) => {
    listeners.set(channel, callback)
    return () => { listeners.delete(channel) }
  },
  send, freezeUpdateWrites: freeze, releaseUpdateWrites: release,
  waitForUpdateWrites: waitForWrites, pendingUpdateWrites: 0,
} }))
vi.mock('../components/panels/agent/agent-panel-session', () => ({ hasUnsentAgentDraft: () => false }))

import { useEditorStore } from '../stores/editor-store'
import { useProjectStore } from '../stores/project-store'
import { useAgentStore } from '../stores/agent-store'
import { useWorkflowStore } from '../stores/workflow-store'
import { useCharacterStore } from '../stores/character-store'
import { flushUpdateWork, registerRendererUpdatePreparation, registerUpdateDirtyProbe } from './update-preparation'

const draft = (id: number, content: string) => ({
  id: `doc:${id}`, type: 'chapter' as const, name: `草稿 ${id}`,
  filePath: `vela://draft/${id}`, content, dirty: true,
})

beforeEach(() => {
  saveDraftContent.mockReset()
  saveDraftContent.mockResolvedValue(undefined)
  listeners.clear(); send.mockClear(); freeze.mockClear(); release.mockClear(); waitForWrites.mockReset()
  waitForWrites.mockResolvedValue(true)
  prepareWorkflow.mockReset()
  prepareWorkflow.mockResolvedValue(true)
  document.body.inert = false
  useEditorStore.setState({ tabs: [], activeTabId: null })
  useProjectStore.setState({ currentProject: { id: 'project-1', path: 'project-a' } as never,
    projectSession: 3, configFieldVersions: {}, loading: false, saveProject: vi.fn().mockResolvedValue(true) } as never)
  useAgentStore.setState({ generating: false, pendingToolApproval: null, pendingSubAgentConfirmation: null,
    conversations: [], ledgerSessions: new Map(), ledgerActivationId: null, manualCompaction: null } as never)
  useWorkflowStore.setState({ activeRuns: [] })
  useCharacterStore.setState({ dirty: false, saving: false })
})

describe('窗口安装屏障', () => {
  it('首次存稿后冻结写入，二次询问不重复保存，结束时释放输入', async () => {
    useEditorStore.setState({ tabs: [draft(1, '正文')] })
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'one' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'one', readiness: 'ready' }))
    expect(document.body.inert).toBe(true)
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
    listeners.get('update:prepare-request')!({ requestId: 'two' })
    expect(send).toHaveBeenCalledWith('update:prepare-response', { requestId: 'two', readiness: 'ready' })
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
    listeners.get('update:prepare-finished')!()
    expect(document.body.inert).toBe(false)
    stop()
  })

  it('满盘等配置保存失败时不回报就绪并解除输入锁', async () => {
    useProjectStore.setState({ saveProject: vi.fn().mockRejectedValue(new Error('ENOSPC')) } as never)
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'full' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'full', readiness: 'dirty' }))
    expect(freeze).not.toHaveBeenCalled()
    expect(document.body.inert).toBe(false)
    stop()
  })

  it('章节卡局部未保存数据阻止安装，探针卸载后可以继续', async () => {
    const unregister = registerUpdateDirtyProbe(() => true)
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'dirty-card' })
    expect(send).toHaveBeenCalledWith('update:prepare-response', { requestId: 'dirty-card', readiness: 'dirty' })
    expect(useProjectStore.getState().saveProject).not.toHaveBeenCalled()
    unregister()
    listeners.get('update:prepare-request')!({ requestId: 'clean-card' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'clean-card', readiness: 'ready' }))
    stop()
  })

  it('角色 Store 有未保存编辑时阻止安装', () => {
    useCharacterStore.setState({ dirty: true })
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'character' })
    expect(send).toHaveBeenCalledWith('update:prepare-response', { requestId: 'character', readiness: 'dirty' })
    stop()
  })

  it('等待存稿期间取消安装，旧请求不能补发就绪回执', async () => {
    let complete: (saved: boolean) => void = () => {}
    useProjectStore.setState({ saveProject: vi.fn().mockImplementation(() => new Promise(resolve => {
      complete = resolve
    })) } as never)
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'cancelled' })
    expect(document.body.inert).toBe(true)
    listeners.get('update:prepare-finished')!()
    complete(true)
    await Promise.resolve(); await Promise.resolve()
    expect(send).not.toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'cancelled', readiness: 'ready' })
    expect(document.body.inert).toBe(false)
    stop()
  })

  it('等待在途写入真实结束后才存稿并回报就绪', async () => {
    let settle: (value: boolean) => void = () => {}
    waitForWrites.mockImplementation(() => new Promise(resolve => { settle = resolve }))
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'writing' })
    expect(document.body.inert).toBe(true)
    expect(useProjectStore.getState().saveProject).not.toHaveBeenCalled()
    settle(true)
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'writing', readiness: 'ready' }))
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
    stop()
  })

  it('在途写入超过等待期限时回报 busy 并恢复输入', async () => {
    waitForWrites.mockResolvedValue(false)
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'timeout' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'timeout', readiness: 'busy' }))
    expect(waitForWrites).toHaveBeenCalledWith(10_000)
    expect(useProjectStore.getState().saveProject).not.toHaveBeenCalled()
    expect(document.body.inert).toBe(false)
    stop()
  })

  it('二次询问发现聊天快照变化时撤销先前的 ready', async () => {
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'first' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'first', readiness: 'ready' }))
    useAgentStore.setState({ conversations: [...useAgentStore.getState().conversations] })
    listeners.get('update:prepare-request')!({ requestId: 'second' })
    expect(send).toHaveBeenCalledWith('update:prepare-response', { requestId: 'second', readiness: 'dirty' })
    expect(document.body.inert).toBe(false)
    stop()
  })

  it('二次询问发现工作流历史变化时撤销先前的 ready', async () => {
    const stop = registerRendererUpdatePreparation()
    listeners.get('update:prepare-request')!({ requestId: 'first' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('update:prepare-response',
      { requestId: 'first', readiness: 'ready' }))
    useWorkflowStore.setState({ history: [...useWorkflowStore.getState().history] })
    listeners.get('update:prepare-request')!({ requestId: 'second' })
    expect(send).toHaveBeenCalledWith('update:prepare-response', { requestId: 'second', readiness: 'dirty' })
    stop()
  })
})

describe('安装前草稿与配置落盘', () => {
  it('工作流检查点落盘失败时保留应用', async () => {
    prepareWorkflow.mockResolvedValue(false)
    expect(await flushUpdateWork()).toBe('dirty')
  })

  it('聊天账本的未知回执阻止安装', async () => {
    useAgentStore.setState({ ledgerSessions: new Map([['chat', { blocked: 'uncertain' }]]) } as never)
    expect(await flushUpdateWork()).toBe('dirty')
  })

  it('保存全部未存草稿与当前配置后才回报就绪', async () => {
    useEditorStore.setState({ tabs: [draft(1, '第一章'), draft(2, '第二章')] })
    expect(await flushUpdateWork()).toBe('ready')
    expect(useProjectStore.getState().saveProject).toHaveBeenCalledTimes(1)
    expect(saveDraftContent.mock.calls).toEqual([
      ['vela://draft/1', '第一章', 'project-a'],
      ['vela://draft/2', '第二章', 'project-a'],
    ])
    expect(useEditorStore.getState().tabs.every(tab => !tab.dirty)).toBe(true)
  })

  it('写入失败时保留未存标记并阻止安装', async () => {
    useEditorStore.setState({ tabs: [draft(1, '仍未落盘')] })
    saveDraftContent.mockRejectedValue(new Error('ENOSPC'))
    expect(await flushUpdateWork()).toBe('dirty')
    expect(useEditorStore.getState().tabs[0].dirty).toBe(true)
  })

  it('未知页签写入语义时先拒绝，不提交部分数据', async () => {
    useEditorStore.setState({ tabs: [{ id: 'memory:1', type: 'memory', name: '记忆', dirty: true }] })
    expect(await flushUpdateWork()).toBe('dirty')
    expect(useProjectStore.getState().saveProject).not.toHaveBeenCalled()
    expect(saveDraftContent).not.toHaveBeenCalled()
  })

  it('保存途中作品会话改变时不写入另一作品', async () => {
    useEditorStore.setState({ tabs: [draft(1, '原作品')] })
    useProjectStore.setState({ saveProject: vi.fn().mockImplementation(async () => {
      useProjectStore.setState({ projectSession: 4 })
      return true
    }) } as never)
    expect(await flushUpdateWork()).toBe('dirty')
    expect(saveDraftContent).not.toHaveBeenCalled()
  })
})
