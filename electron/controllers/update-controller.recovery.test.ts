import { afterEach, describe, expect, it, vi } from 'vitest'

const { handlers, windows, readVerifiedInstallerMock, readPendingInstallerMock, stageInstallerMock } = vi.hoisted(() => ({
  handlers: new Map<string, () => unknown>(),
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: {
    id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn>
  } }>,
  readVerifiedInstallerMock: vi.fn(),
  readPendingInstallerMock: vi.fn(),
  stageInstallerMock: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.7', getName: () => 'NovelForge', getPath: () => '' },
  BrowserWindow: { getAllWindows: () => windows },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn() },
}))
vi.mock('../security/ipc-guard', () => ({
  guardedHandle: (channel: string, handler: () => unknown) => { handlers.set(channel, handler) },
}))
vi.mock('../update/legacy-package', () => ({
  LAUNCH_INSTALLER_NAME: 'NovelForge-Verified-Installer.exe',
  readVerifiedInstaller: readVerifiedInstallerMock,
  readPendingInstaller: readPendingInstallerMock,
  stageVerifiedInstaller: stageInstallerMock,
}))
vi.mock('../update/prepare-update', () => ({ awaitWindowReadiness: vi.fn().mockResolvedValue('ready') }))
vi.mock('../utils/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('../ollama-registry', () => ({ downloadBlob: vi.fn(), probePath: vi.fn() }))
vi.mock('../net-path', () => ({ buildPathCandidates: vi.fn(() => []), rankPaths: vi.fn(() => []) }))

import { registerUpdateController } from './update-controller'

const receipt = {
  version: '0.1.8', size: 16, digest: `sha256:${'a'.repeat(64)}`,
  url: 'https://github.com/LunaRime/novelforge/releases/download/v0.1.8/NovelForge-0.1.8-Installer.exe',
}

afterEach(() => {
  vi.restoreAllMocks()
  handlers.clear()
  windows.length = 0
  readVerifiedInstallerMock.mockReset()
  readPendingInstallerMock.mockReset()
  stageInstallerMock.mockReset()
})

describe('安装前缓存失效后的恢复', () => {
  it('重验发现安装包损坏时退出已下载状态，允许再次检查', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    try {
      readVerifiedInstallerMock.mockResolvedValueOnce(receipt).mockResolvedValueOnce(null)
      readPendingInstallerMock.mockResolvedValue(null)
      registerUpdateController()
      await vi.waitFor(async () => {
        expect((await handlers.get('update:get-status')!()) as { status: string }).toMatchObject({ status: 'downloaded' })
      })

      const result = await handlers.get('update:install')!()
      expect(result).toMatchObject({ success: false })
      expect(await handlers.get('update:get-status')!()).toMatchObject({ status: 'error' })
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

  it('窗口准备期间安装包发生变化时同样解除已下载状态', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    windows.push({ isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false, send: vi.fn() } })
    try {
      readVerifiedInstallerMock.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt).mockResolvedValueOnce(null)
      readPendingInstallerMock.mockResolvedValue(null)
      registerUpdateController()
      await vi.waitFor(async () => {
        expect((await handlers.get('update:get-status')!()) as { status: string }).toMatchObject({ status: 'downloaded' })
      })

      expect(await handlers.get('update:install')!()).toMatchObject({ success: false })
      expect(await handlers.get('update:get-status')!()).toMatchObject({ status: 'error' })
      expect(stageInstallerMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })
})
