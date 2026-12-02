import { expect, it, vi } from 'vitest'
import { createWorkflowRuntime, type WorkflowRuntimePorts } from './workflow-runtime'
import type { CheckpointData, WorkflowDefinition } from '../../shared/workflow-types'
import { WorkflowWaitingForAuthor } from './workflow-waiting'
import { selectCompressionBatch } from '../agent/archive-codec'

function fixture(label: string) {
  let checkpoint: CheckpointData | null = null
  let sequence = 0
  const listener = vi.fn()
  const events = new Set([listener])
  const step = vi.fn(async () => `${label} completed`)
  const project = { id: label, path: `/${label}`, session: 1 }
  const definition: WorkflowDefinition = {
    type: 'directory', title: label, rehydrateParams: { label }, steps: [
      { name: 'first', description: '', executor: async (_step, context, callbacks) => {
        context.data.owner = label
        callbacks.appendText(label)
        return label
      } },
      { name: 'second', description: '', executor: step },
    ],
  }
  const ports: WorkflowRuntimePorts = {
    id: () => String(++sequence),
    project: { current: () => project, subscribe: () => () => {} },
    checkpoint: {
      read: async () => checkpoint,
      write: data => { checkpoint = structuredClone(data) },
      clear: () => { checkpoint = null },
    },
    output: { append: vi.fn(), delete: vi.fn(), read: vi.fn() },
    emitComplete: event => { for (const callback of events) callback(event) },
    rehydrate: async () => () => definition,
  }
  const runtime = createWorkflowRuntime(ports)
  return { ...runtime, definition, listener, step, ports, project, checkpoint: () => checkpoint, unsubscribe: () => events.delete(listener) }
}

it('keeps approval, checkpoint, output and subscriptions isolated for identical run ids', async () => {
  const a = fixture('A')
  const b = fixture('B')
  const first = a.store.getState().startWorkflow(a.definition, true)
  const second = b.store.getState().startWorkflow(b.definition, true)
  await vi.waitFor(() => {
    expect(a.store.getState().waitingRuns['1']).toBeDefined()
    expect(b.store.getState().waitingRuns['1']).toBeDefined()
  })
  expect(a.checkpoint()?.contextData?.['1'].owner).toBe('A')
  expect(b.checkpoint()?.contextData?.['1'].owner).toBe('B')
  expect(b.checkpoint()?.waitingRuns['1']).toBeDefined()
  expect(a.ports.output.append).toHaveBeenCalledWith('1', 0, 'A')
  expect(b.ports.output.append).toHaveBeenCalledWith('1', 0, 'B')
  const bCheckpoint = b.checkpoint()

  a.store.getState().cancelWorkflow('1')
  await first
  expect(a.step).not.toHaveBeenCalled()
  expect(b.step).not.toHaveBeenCalled()
  expect(b.checkpoint()).toEqual(bCheckpoint)
  expect(b.listener).not.toHaveBeenCalled()
  a.unsubscribe()
  b.store.getState().confirmContinue('1')
  await second
  expect(b.step).toHaveBeenCalledOnce()
  expect(a.listener).not.toHaveBeenCalled()
  expect(b.listener).toHaveBeenCalledWith({ type: 'directory', runId: '1', status: 'success' })
  expect(b.store.getState().history[0].steps[1].result).toBe('B completed')
})

it('安装前等待空检查点持久化，并在写入失败时拒绝就绪', async () => {
  const runtime = fixture('update')
  let finish!: () => void
  const write = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  runtime.ports.checkpoint.write = write
  const preparing = runtime.prepareCheckpointForUpdate()
  expect(write).toHaveBeenCalledWith(expect.objectContaining({ activeRuns: [], waitingRuns: {} }))
  finish()
  await expect(preparing).resolves.toBe(true)
  runtime.ports.checkpoint.write = vi.fn().mockRejectedValue(new Error('ENOSPC'))
  await expect(runtime.prepareCheckpointForUpdate()).resolves.toBe(false)
})

it('安装前拒绝活跃任务及检查点写入时改变的任务状态', async () => {
  const runtime = fixture('update')
  const running = runtime.store.getState().startWorkflow(runtime.definition, true)
  await vi.waitFor(() => expect(runtime.store.getState().activeRuns).toHaveLength(1))
  await expect(runtime.prepareCheckpointForUpdate()).resolves.toBe(false)
  runtime.store.getState().cancelWorkflow('1')
  await running

  let finish!: () => void
  runtime.ports.checkpoint.write = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const preparing = runtime.prepareCheckpointForUpdate()
  runtime.store.setState({ history: [...runtime.store.getState().history] })
  finish()
  await expect(preparing).resolves.toBe(false)
})

it('keeps the new project checkpoint when the former project finishes', async () => {
  const runtime = fixture('A')
  let finish!: () => void
  const first = runtime.store.getState().startWorkflow({
    ...runtime.definition,
    steps: [{ name: 'pending', description: '', executor: () => new Promise<void>(resolve => { finish = resolve }) }],
  })
  runtime.project.session++
  const second = runtime.store.getState().startWorkflow(runtime.definition, true)
  expect(runtime.store.getState().isRunCurrent('1')).toBe(false)
  try {
    await vi.waitFor(() => expect(runtime.checkpoint()?.activeRuns).toHaveLength(1))
    const current = runtime.checkpoint()
    expect(current?.activeRuns[0].id).not.toBe('1')
    finish()
    await first
    expect(runtime.store.getState().isRunCurrent('1')).toBe(false)
    expect(runtime.checkpoint()).toEqual(current)
  } finally {
    finish?.()
    runtime.store.getState().cancelWorkflow()
    await Promise.all([first, second])
  }
})

it('reports cancellation as requested until the specific executor settles', async () => {
  const runtime = fixture('A')
  let finish!: () => void
  const pending = runtime.store.getState().startWorkflow({
    ...runtime.definition,
    steps: [{ name: 'pending', description: '', executor: () => new Promise<void>(resolve => { finish = resolve }) }],
  })
  try {
    runtime.store.getState().cancelWorkflow('1')
    expect(runtime.store.getState().activeRuns[0]).toMatchObject({ id: '1', cancellation: 'requested' })
    expect(runtime.store.getState().history).toEqual([])
    expect(runtime.ports.output.delete).not.toHaveBeenCalled()
  } finally {
    finish()
    await pending
  }
  expect(runtime.store.getState().activeRuns).toEqual([])
  expect(runtime.store.getState().history[0]).toMatchObject({ id: '1', cancellation: 'cancelled', status: 'failed' })
  expect(runtime.ports.output.delete).toHaveBeenCalledOnce()
  expect(runtime.listener).not.toHaveBeenCalled()
})

it('同一聊天操作重复启动只共享一个 runId，检查点保留该身份', async () => {
  const runtime = fixture('writing')
  const options = { operationId: 'inspect-same-draft', onStarted: vi.fn() }
  const running = runtime.store.getState().startWorkflow(runtime.definition, true, options)
  await vi.waitFor(() => expect(runtime.checkpoint()?.activeRuns[0].id).toBe(options.operationId))
  await expect(runtime.store.getState().startWorkflow(runtime.definition, true, options)).resolves.toBe(options.operationId)
  expect(runtime.store.getState().activeRuns).toHaveLength(1)
  await vi.waitFor(() => expect(runtime.store.getState().waitingRuns[options.operationId]).toBeDefined())
  runtime.store.getState().confirmContinue(options.operationId)
  await expect(running).resolves.toBe(options.operationId)
  expect(runtime.step).toHaveBeenCalledOnce()
  expect(options.onStarted.mock.calls).toEqual([[options.operationId], [options.operationId]])

  const reopened = createWorkflowRuntime(runtime.ports)
  await reopened.store.getState().restoreCheckpoint()
  await expect(reopened.store.getState().startWorkflow(runtime.definition, false, options)).resolves.toBe(options.operationId)
  expect(reopened.store.getState().history[0]).toMatchObject({ id: options.operationId, status: 'completed' })
  expect(runtime.step).toHaveBeenCalledOnce()
})

it('恢复待作者任务只重试当前步骤，保留此前草稿回执', async () => {
  const original = fixture('receipt')
  const previous = vi.fn(async (_step, context) => {
    context.data.draftId = 41
  })
  let approved = false
  const finalize = vi.fn(async (_step, context) => {
    expect(context.data.draftId).toBe(41)
    if (!approved) throw new WorkflowWaitingForAuthor('等待作者')
    return '已提交草稿 41'
  })
  const definition: WorkflowDefinition = {
    ...original.definition,
    steps: [{ name: '保存草稿', description: '', executor: previous },
      { name: '定稿', description: '', executor: finalize }],
  }
  const pending = original.store.getState().startWorkflow(definition, false, { operationId: 'same-run' })
  await vi.waitFor(() => expect(original.checkpoint()?.waitingRuns['same-run']?.waitingAfterStepIndex).toBe(0))
  const checkpoint = original.checkpoint()
  const conversation = [
    { id: 'initial-message', role: 'user' as const, content: '写完当前章节，等待授权。', createdAt: 1 },
    { id: 'latest-message', role: 'user' as const, content: '继续。', createdAt: 2 },
  ]
  const compressed = selectCompressionBatch(conversation, 1)
  expect(compressed.batch.map(message => message.id)).toEqual(['initial-message'])
  expect(compressed.rest.map(message => message.id)).toEqual(['latest-message'])
  original.store.getState().cancelWorkflow('same-run')
  await pending
  finalize.mockClear()

  const restored = createWorkflowRuntime({ ...original.ports,
    checkpoint: { ...original.ports.checkpoint, read: async () => checkpoint },
    rehydrate: async () => () => definition,
  })
  await restored.store.getState().restoreCheckpoint()
  expect(restored.store.getState().activeRuns[0]).toMatchObject({ id: 'same-run', status: 'waiting' })
  await restored.store.getState().restoreCheckpoint()
  expect(restored.store.getState().activeRuns).toHaveLength(1)
  approved = true
  restored.store.getState().confirmContinue('same-run')
  await vi.waitFor(() => expect(restored.store.getState().history[0]).toMatchObject({ id: 'same-run', status: 'completed' }))
  expect(previous).toHaveBeenCalledOnce()
  expect(finalize).toHaveBeenCalledOnce()
})
