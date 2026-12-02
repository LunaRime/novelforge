import { afterEach, describe, expect, it, vi } from 'vitest'
import { ipc } from './ipc-client'

afterEach(() => {
  ipc.releaseUpdateWrites()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('更新安装期间的 IPC 写入屏障', () => {
  it('等待在途写入完成，冻结后拒绝新写入，安装控制仍可响应', async () => {
    let complete: (value: { success: boolean }) => void = () => {}
    const invoke = vi.fn((channel: string) => channel === 'config:set'
      ? new Promise<{ success: boolean }>(resolve => { complete = resolve })
      : Promise.resolve({ success: true }))
    vi.stubGlobal('window', { novelforgeAPI: { invoke } })
    const writing = ipc.invoke('config:set', { theme: 'dark' })
    expect(ipc.pendingUpdateWrites).toBe(1)
    expect(ipc.freezeUpdateWrites()).toBe(false)
    const settled = ipc.waitForUpdateWrites(1000)
    complete({ success: true })
    await writing
    await expect(settled).resolves.toBe(true)
    expect(ipc.pendingUpdateWrites).toBe(0)
    expect(ipc.freezeUpdateWrites()).toBe(true)
    await expect(ipc.invoke('config:set', { theme: 'light' })).rejects.toThrow()
    await expect(ipc.invoke('update:install')).resolves.toEqual({ success: true })
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('调用方超时后仍等待主进程写入的真实结束', async () => {
    vi.useFakeTimers()
    let complete: (value: { success: boolean }) => void = () => {}
    vi.stubGlobal('window', { novelforgeAPI: { invoke: () =>
      new Promise<{ success: boolean }>(resolve => { complete = resolve }) } })
    const writing = ipc.invoke('config:set', { theme: 'dark' })
    const failed = expect(writing).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(30_001)
    await failed
    expect(ipc.pendingUpdateWrites).toBe(1)
    expect(ipc.freezeUpdateWrites()).toBe(false)
    const waiting = ipc.waitForUpdateWrites(10_000)
    await vi.advanceTimersByTimeAsync(10_001)
    await expect(waiting).resolves.toBe(false)
    complete({ success: true })
    await Promise.resolve()
    expect(ipc.pendingUpdateWrites).toBe(0)
  })
})
