// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AllEventChannels } from '../shared/ipc-channels'

const invokeMock = vi.hoisted(() => vi.fn())
const onMock = vi.hoisted(() => vi.fn())
vi.mock('../services/ipc-client', () => ({ ipc: { invoke: invokeMock, on: onMock, isElectron: true } }))

import { useUpdateStore } from './update-store'

let statusEvent: (data: AllEventChannels['update:status-changed']) => void = () => {}

beforeEach(() => {
  invokeMock.mockReset()
  onMock.mockReset()
  onMock.mockImplementation((channel, callback) => {
    if (channel === 'update:status-changed') statusEvent = callback
    return () => {}
  })
  useUpdateStore.setState({ status: 'available', updateInfo: { version: '9.9.9' } as never, error: null })
})

describe('更新状态重启恢复', () => {
  it('订阅后读取主进程快照，恢复已校验安装包的已下载状态', async () => {
    invokeMock.mockImplementation((channel) => Promise.resolve(channel === 'update:get-status'
      ? { status: 'downloaded', info: { version: '0.1.8' } }
      : { currentVersion: '0.1.7', appName: 'NovelForge' }))
    const dispose = useUpdateStore.getState().init()
    await vi.waitFor(() => expect(useUpdateStore.getState().status).toBe('downloaded'))
    expect(useUpdateStore.getState().updateInfo?.version).toBe('0.1.8')
    dispose()
  })

  it('快照请求期间收到的新事件优先，旧快照不能覆盖新目标', async () => {
    let reply: (value: { status: 'downloaded'; info: { version: string } }) => void = () => {}
    invokeMock.mockImplementation((channel) => channel === 'update:get-status'
      ? new Promise(resolve => { reply = resolve })
      : Promise.resolve({ currentVersion: '0.1.7', appName: 'NovelForge' }))
    const dispose = useUpdateStore.getState().init()
    statusEvent({ status: 'available', info: { version: '0.1.9' } as never })
    reply({ status: 'downloaded', info: { version: '0.1.8' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(useUpdateStore.getState().status).toBe('available')
    expect(useUpdateStore.getState().updateInfo?.version).toBe('0.1.9')
    dispose()
  })
})

describe('downloadUpdate 启动语义', () => {
  it('invoke 返回成功时只结束 loading，不直接置 downloaded', async () => {
    invokeMock.mockResolvedValue({ success: true })
    const ok = await useUpdateStore.getState().downloadUpdate()
    expect(ok).toBe(true)
    expect(useUpdateStore.getState().status).toBe('available')
    expect(useUpdateStore.getState().loading).toBe(false)
  })
})

describe('checkForUpdates 错误语义', () => {
  it('检查失败时保持 error，而不是改写成 no-update', async () => {
    invokeMock.mockResolvedValue({ hasUpdate: false, error: 'network down' })
    const ok = await useUpdateStore.getState().checkForUpdates()
    expect(ok).toBe(false)
    expect(useUpdateStore.getState().status).toBe('error')
    expect(useUpdateStore.getState().error).toBe('network down')
  })

  it('下载完成后再次检查仍保留已下载状态', async () => {
    useUpdateStore.setState({ status: 'downloaded', updateInfo: { version: '0.1.8' } as never })
    invokeMock.mockResolvedValue({ hasUpdate: true, info: { version: '0.1.8' } })
    const ok = await useUpdateStore.getState().checkForUpdates()
    expect(ok).toBe(true)
    expect(useUpdateStore.getState().status).toBe('downloaded')
  })

  it('检查请求期间下载完成时，旧检查结果不能降级状态', async () => {
    let reply: (value: { hasUpdate: boolean; info: { version: string } }) => void = () => {}
    invokeMock.mockImplementation(() => new Promise(resolve => { reply = resolve }))
    const checking = useUpdateStore.getState().checkForUpdates()
    useUpdateStore.setState({ status: 'downloaded', updateInfo: { version: '0.1.9' } as never })
    reply({ hasUpdate: true, info: { version: '0.1.8' } })
    expect(await checking).toBe(true)
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().updateInfo?.version).toBe('0.1.9')
  })

  it('检查请求失败晚于下载事件时，保留下载状态', async () => {
    let fail: (reason: Error) => void = () => {}
    invokeMock.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
    const checking = useUpdateStore.getState().checkForUpdates()
    useUpdateStore.setState({ status: 'downloading', updateInfo: { version: '0.1.8' } as never })
    fail(new Error('network down'))
    expect(await checking).toBe(false)
    expect(useUpdateStore.getState().status).toBe('downloading')
    expect(useUpdateStore.getState().error).toBeNull()
  })
})
