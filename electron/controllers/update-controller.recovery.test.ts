import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { handlers, windows, readVerifiedInstallerMock, readPendingInstallerMock, stageInstallerMock, readinessMock,
  fileReadyMock, readAttemptMock, advanceAttemptMock, beginAttemptMock, snapshotMock, closeDatabaseMock,
  initDatabaseMock, spawnMock, quitMock, exportSnapshotMock, openDialogMock, connectionState, projectDatabase } = vi.hoisted(() => ({
  handlers: new Map<string, () => unknown>(),
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: {
    id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn>
  } }>,
  readVerifiedInstallerMock: vi.fn(),
  readPendingInstallerMock: vi.fn(),
  stageInstallerMock: vi.fn(),
  readinessMock: vi.fn().mockResolvedValue('ready'),
  fileReadyMock: vi.fn().mockResolvedValue(true),
  readAttemptMock: vi.fn().mockResolvedValue(null),
  advanceAttemptMock: vi.fn(),
  beginAttemptMock: vi.fn(),
  snapshotMock: vi.fn(),
  closeDatabaseMock: vi.fn(),
  initDatabaseMock: vi.fn(),
  spawnMock: vi.fn(),
  quitMock: vi.fn(),
  exportSnapshotMock: vi.fn(),
  openDialogMock: vi.fn(),
  connectionState: { open: true },
  projectDatabase: { path: 'project-a', db: { pragma: vi.fn(() => 'ok') } },
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.7', getName: () => 'NovelForge', getPath: () => '', quit: quitMock },
  BrowserWindow: { getAllWindows: () => windows, fromWebContents: () => null },
  dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: openDialogMock },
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
  selectLegacyInstaller: (_version: string, assets: unknown[]) => assets[0] ?? null,
}))
vi.mock('../update/prepare-update', () => ({ awaitWindowReadiness: readinessMock }))
vi.mock('../update/file-project-readiness', () => ({ prepareFileProjectForUpdate: fileReadyMock }))
vi.mock('../update/attempt-store', () => ({
  readUpdateAttempt: readAttemptMock, advanceUpdateAttempt: advanceAttemptMock, beginUpdateAttempt: beginAttemptMock,
}))
vi.mock('../update/project-snapshot-adapter', () => ({
  prepareProjectSnapshotForUpdate: snapshotMock, exportVerifiedProjectSnapshot: exportSnapshotMock,
}))
vi.mock('node:child_process', () => ({ spawn: spawnMock }))
vi.mock('../database', () => ({
  getCurrentProjectPath: () => connectionState.open ? projectDatabase.path : null,
  getProjectDb: () => connectionState.open ? projectDatabase.db : null,
  closeProjectDatabaseForUpdate: closeDatabaseMock,
  initProjectDatabase: initDatabaseMock,
}))
vi.mock('../utils/config-utils', () => ({
  NOVELFORGE_HOME: 'test-home', GLOBAL_CONFIG_PATH: 'test-config.json', DEFAULT_GLOBAL_CONFIG: {},
  readJsonFile: () => ({ updateChannel: 'stable' }), writeJsonFile: vi.fn(),
}))
vi.mock('../utils/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('../ollama-registry', () => ({ downloadBlob: vi.fn(), probePath: vi.fn() }))
vi.mock('../net-path', () => ({ buildPathCandidates: vi.fn(() => []), rankPaths: vi.fn(() => []) }))

import { registerUpdateController, resetDownloadStateForTest } from './update-controller'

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
  readinessMock.mockReset().mockResolvedValue('ready')
  fileReadyMock.mockReset().mockResolvedValue(true)
  readAttemptMock.mockReset().mockResolvedValue(null)
  advanceAttemptMock.mockReset()
  beginAttemptMock.mockReset()
  snapshotMock.mockReset()
  closeDatabaseMock.mockReset()
  initDatabaseMock.mockReset()
  spawnMock.mockReset()
  quitMock.mockReset()
  exportSnapshotMock.mockReset()
  openDialogMock.mockReset()
  connectionState.open = true
  projectDatabase.path = 'project-a'
  projectDatabase.db.pragma.mockReset().mockReturnValue('ok')
  resetDownloadStateForTest()
  vi.unstubAllGlobals()
})

it('恢复入口只导出安装回执关联的快照，并拒绝作品目录内部目标', async () => {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  readPendingInstallerMock.mockResolvedValue(null)
  const root = await mkdtemp(path.join(tmpdir(), 'nf-recovery-picker-'))
  const projectRoot = path.join(root, 'project-a')
  const outside = path.join(root, 'recovery-output')
  await Promise.all([mkdir(path.join(projectRoot, 'subfolder'), { recursive: true }), mkdir(outside)])
  try {
    const snapshot = { projectPath: projectRoot, fileName: '11111111-1111-1111-1111-111111111111.db' }
    readAttemptMock.mockResolvedValue({ fromVersion: '0.1.7', projectSnapshot: snapshot })
    registerUpdateController()
    expect(await handlers.get('update:get-recovery')!()).toEqual({ available: true, fromVersion: '0.1.7' })
    const exportSnapshot = handlers.get('update:export-snapshot')! as (event: unknown) => Promise<unknown>
    openDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(projectRoot, 'subfolder')] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [outside] })
    expect(await exportSnapshot({ sender: {} })).toEqual({ status: 'invalid-directory' })
    expect(exportSnapshotMock).not.toHaveBeenCalled()
    exportSnapshotMock.mockResolvedValue('recovery-output/recovered.db')
    expect(await exportSnapshot({ sender: {} })).toEqual({ status: 'exported', filePath: 'recovery-output/recovered.db' })
    // Windows CI 的临时目录可能使用短用户名；导出入口传递的是规范化后的真实路径。
    expect(exportSnapshotMock).toHaveBeenCalledWith(snapshot, await realpath(outside))
  } finally { await rm(root, { recursive: true, force: true }) }
})

/** 安装控制器测试保留真实窗口与 IPC 状态机，仅模拟进程和数据库边界。 */
function prepareInstallTest(): void {
  vi.spyOn(fs, 'existsSync').mockReturnValue(true)
  vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from('verified-updater'))
  vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as fs.Stats)
  vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined)
  vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined)
  vi.spyOn(fs, 'renameSync').mockImplementation(() => undefined)
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  windows.push({ isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false, send: vi.fn() } })
  readVerifiedInstallerMock.mockResolvedValue(receipt)
  readPendingInstallerMock.mockResolvedValue(null)
  stageInstallerMock.mockResolvedValue(undefined)
  snapshotMock.mockResolvedValue({ projectPath: 'project-a' })
  beginAttemptMock.mockResolvedValue({ attemptId: 'attempt' })
  advanceAttemptMock.mockResolvedValue({ attemptId: 'attempt' })
  closeDatabaseMock.mockImplementation(async () => { connectionState.open = false })
  initDatabaseMock.mockImplementation(() => { connectionState.open = true })
}

describe('检查、下载和安装的互斥状态', () => {
  it('并发检查共用一次 Release 请求，检查未结束时拒绝下载', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    readVerifiedInstallerMock.mockResolvedValue(null)
    readPendingInstallerMock.mockResolvedValue(null)
    let reply: (value: unknown) => void = () => {}
    const fetchMock = vi.fn(() => new Promise(resolve => { reply = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      registerUpdateController()
      const first = handlers.get('update:check')!()
      const second = handlers.get('update:check')!()
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(await handlers.get('update:download')!()).toMatchObject({ success: false })
      reply({ ok: true, json: async () => [{
        tag_name: 'v0.1.8', prerelease: false, draft: false, published_at: '', body: null,
        assets: [{ name: 'NovelForge-0.1.8-Installer.exe', size: 16, digest: receipt.digest,
          browser_download_url: receipt.url }],
      }] })
      expect(await first).toMatchObject({ hasUpdate: true, info: { version: '0.1.8' } })
      expect(await second).toMatchObject({ hasUpdate: true, info: { version: '0.1.8' } })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

  it('安装准备未结束时拒绝第二次安装且检查不覆盖已下载目标', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    windows.push({ isDestroyed: () => false, webContents: { id: 2, isDestroyed: () => false, send: vi.fn() } })
    readVerifiedInstallerMock.mockResolvedValue(receipt)
    readPendingInstallerMock.mockResolvedValue(null)
    let finish: (value: string) => void = () => {}
    readinessMock.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    try {
      registerUpdateController()
      await vi.waitFor(async () => expect(await handlers.get('update:get-status')!()).toMatchObject({ status: 'downloaded' }))
      const installing = handlers.get('update:install')!()
      await vi.waitFor(() => expect(readinessMock).toHaveBeenCalledTimes(1))
      expect(await handlers.get('update:install')!()).toMatchObject({ success: false })
      expect(await handlers.get('update:check')!()).toMatchObject({ hasUpdate: true, info: { version: '0.1.8' } })
      finish('busy')
      expect(await installing).toMatchObject({ success: false })
      expect(stageInstallerMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })
})

describe('安装前缓存失效后的恢复', () => {
  it('文件项目恢复失败时不复制或启动安装器', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
    windows.push({ isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false, send: vi.fn() } })
    try {
      readVerifiedInstallerMock.mockResolvedValue(receipt)
      readPendingInstallerMock.mockResolvedValue(null)
      fileReadyMock.mockResolvedValue(false)
      registerUpdateController()
      await vi.waitFor(async () => expect(await handlers.get('update:get-status')!()).toMatchObject({ status: 'downloaded' }))
      expect(await handlers.get('update:install')!()).toMatchObject({ success: false })
      expect(fileReadyMock).toHaveBeenCalledOnce()
      expect(stageInstallerMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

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

describe('独立更新器启动与数据库连接交接', () => {
  it('启动更新器前关闭项目连接，更新器提前退出后恢复同一作品连接', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    try {
      prepareInstallTest()
      const child = new EventEmitter() as EventEmitter & { unref: () => void }
      child.unref = vi.fn()
      spawnMock.mockImplementation(() => {
        expect(connectionState.open).toBe(false)
        queueMicrotask(() => child.emit('spawn'))
        return child
      })
      registerUpdateController()
      expect(await handlers.get('update:install')!()).toEqual({ success: true })
      expect(spawnMock).toHaveBeenCalledWith(expect.stringMatching(/NovelForgeUpdater\.exe$/),
        [`--sha256=${'a'.repeat(64)}`, '--version=0.1.8', `--old-pid=${process.pid}`],
        expect.objectContaining({ detached: true, windowsHide: false }))
      expect(closeDatabaseMock).toHaveBeenCalledWith('project-a', projectDatabase.db)
      child.emit('exit', 0)
      expect(initDatabaseMock).toHaveBeenCalledOnce()
      expect(initDatabaseMock).toHaveBeenCalledWith('project-a')
      expect(connectionState.open).toBe(true)
      expect(windows[0].webContents.send).toHaveBeenCalledWith('update:prepare-finished')
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

  it('更新器仍运行时主动退出旧程序，让独立进程完成替换', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    try {
      prepareInstallTest()
      const child = new EventEmitter() as EventEmitter & { unref: () => void }
      child.unref = vi.fn()
      spawnMock.mockImplementation(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child
      })
      registerUpdateController()
      expect(await handlers.get('update:install')!()).toEqual({ success: true })
      const timer = vi.mocked(setTimeout).mock.calls.at(-1)?.[0]
      expect(typeof timer).toBe('function')
      if (typeof timer === 'function') timer()
      expect(quitMock).toHaveBeenCalledOnce()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

  it('更新器进程启动失败后恢复数据库并记录失败回执', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    try {
      prepareInstallTest()
      spawnMock.mockImplementation(() => {
        expect(connectionState.open).toBe(false)
        const child = new EventEmitter()
        queueMicrotask(() => child.emit('error', new Error('spawn denied')))
        return child
      })
      registerUpdateController()
      expect(await handlers.get('update:install')!()).toMatchObject({ success: false, error: 'spawn denied' })
      expect(initDatabaseMock).toHaveBeenCalledWith('project-a')
      expect(connectionState.open).toBe(true)
      expect(advanceAttemptMock).toHaveBeenCalledWith(expect.stringMatching(/updates$/), 'attempt', 'launch-failed')
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

  it('独立更新器复制后散列变化时拒绝启动并恢复数据库', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    try {
      prepareInstallTest()
      vi.mocked(fs.readFileSync).mockReturnValueOnce(Buffer.from('verified-updater'))
        .mockReturnValueOnce(Buffer.from('damaged-updater'))
      registerUpdateController()
      expect(await handlers.get('update:install')!()).toMatchObject({ success: false, error: '独立更新器复制校验失败' })
      expect(spawnMock).not.toHaveBeenCalled()
      expect(connectionState.open).toBe(true)
      expect(advanceAttemptMock).toHaveBeenCalledWith(expect.stringMatching(/updates$/), 'attempt', 'launch-failed')
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })

  it('安装包散列参数格式无效时拒绝启动更新器', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
    try {
      prepareInstallTest()
      readVerifiedInstallerMock.mockResolvedValue({ ...receipt, digest: 'sha256:invalid' })
      registerUpdateController()
      expect(await handlers.get('update:install')!()).toMatchObject({ success: false, error: '安装包散列格式无效' })
      expect(spawnMock).not.toHaveBeenCalled()
      expect(connectionState.open).toBe(true)
    } finally {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(process, 'arch', arch)
    }
  })
})

it('项目健康回执只接受目标版本与同一已恢复数据库', async () => {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  readPendingInstallerMock.mockResolvedValue(null)
  readAttemptMock.mockResolvedValue({ phase: 'renderer-ready', targetVersion: '0.1.7', attemptId: 'attempt',
    projectSnapshot: { projectPath: 'project-a' } })
  registerUpdateController()
  const ready = handlers.get('update:project-ready')! as (_event: unknown, path: string) => Promise<{ acknowledged: boolean }>
  expect(await ready({}, 'project-b')).toEqual({ acknowledged: false })
  projectDatabase.db.pragma.mockReturnValue('corrupt')
  expect(await ready({}, 'project-a')).toEqual({ acknowledged: false })
  projectDatabase.db.pragma.mockReturnValue('ok')
  expect(await ready({}, 'project-a')).toEqual({ acknowledged: true })
  expect(advanceAttemptMock).toHaveBeenCalledWith(expect.stringMatching(/updates$/), 'attempt', 'project-ready')
})

it('并发启动回执只推进一次，已完成阶段的重试不回退', async () => {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as NodeJS.Timeout)
  readPendingInstallerMock.mockResolvedValue(null)
  readAttemptMock.mockResolvedValue({ phase: 'launched', targetVersion: '0.1.7', attemptId: 'attempt' })
  let finish!: (value: unknown) => void
  advanceAttemptMock.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  registerUpdateController()
  const ready = handlers.get('update:renderer-ready')! as () => Promise<{ acknowledged: boolean }>
  const first = ready()
  const second = ready()
  await vi.waitFor(() => expect(advanceAttemptMock).toHaveBeenCalledTimes(1))
  finish({ phase: 'renderer-ready' })
  expect(await Promise.all([first, second])).toEqual([{ acknowledged: true }, { acknowledged: true }])
  readAttemptMock.mockResolvedValue({ phase: 'project-ready', targetVersion: '0.1.7', attemptId: 'attempt' })
  expect(await ready()).toEqual({ acknowledged: true })
  expect(advanceAttemptMock).toHaveBeenCalledTimes(1)
})
