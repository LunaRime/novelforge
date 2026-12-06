/**
 * 应用更新 & 卸载控制器
 *
 * 功能：
 * 1. 自动更新 — 按保存的渠道选择 GitHub Release，复用自建下载器
 *    （多路径测速选路 / 断点续传 / sha256 校验）下载完整安装包，运行 NSIS 升级。
 * 2. 卸载 — 触发 NSIS 卸载程序 + 清理用户数据
 *
 * 设计（2026-10-14 起替换 electron-updater）：
 * - 检查源用 GitHub API `/releases`（拿 Installer.exe 的 browser_download_url + digest），
 *   不再依赖 latest.yml / blockmap 的差分元数据。
 * - 下载复用 `electron/ollama-registry.ts` 的 `downloadBlob`（断点续传 + 停顿换路）
 *   与 `electron/net-path.ts` 的候选路径（直连 / 代理测速排序）——与模型下载同一套。
 * - 校验用 GitHub 为 asset 自动计算的 `sha256` digest（`sha256:hex` 格式，直接喂 downloadBlob）。
 * - 安装 = 窗口与写入屏障通过、数据库快照及连接关闭后运行已校验的 Installer.exe；
 *   先登记已启动回执，再主动退出旧进程，让更新进度页替换程序文件。
 * - 检查时机：启动后延迟 + 运行中定时（「发布推送到用户」）。
 */

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  LAUNCH_INSTALLER_NAME, readPendingInstaller, readVerifiedInstaller, recordPendingInstaller,
  recordVerifiedInstaller, selectLegacyInstaller, stageVerifiedInstaller,
} from '../update/legacy-package'
import { advanceUpdateAttempt, beginUpdateAttempt, readUpdateAttempt } from '../update/attempt-store'
import { awaitWindowReadiness, type PreparationResponse } from '../update/prepare-update'
import { prepareFileProjectForUpdate } from '../update/file-project-readiness'
import { setLearningInstallPreparing } from '../learning/experiment-availability'
import { logger } from '../utils/logger'
import { t } from '../../src/shared/locale'
import {
  NOVELFORGE_HOME,
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_PATH,
  readJsonFile,
  writeJsonFile,
} from '../utils/config-utils'
import { guardedHandle } from '../security/ipc-guard'
import { createElectronTransport } from '../net/electron-net-transport'
import { downloadBlob, probePath } from '../ollama-registry'
import { buildPathCandidates, rankPaths } from '../net-path'
import { safeErrorMessage } from '../utils/error-utils'
import type { GlobalConfig, UpdateInfo, UpdateProgressInfo } from '../../src/shared/ipc-channels'

const GITHUB_API_RELEASES = 'https://api.github.com/repos/LunaRime/novelforge/releases'
const UPDATE_DIR = path.join(NOVELFORGE_HOME, 'updates')
const LAUNCH_INSTALLER_PATH = path.join(UPDATE_DIR, LAUNCH_INSTALLER_NAME)
const UPDATER_NAME = 'NovelForgeUpdater.exe'
const LAUNCH_UPDATER_PATH = path.join(UPDATE_DIR, UPDATER_NAME)

/** 启动后首次检查的延迟（避免拖慢启动） */
const STARTUP_CHECK_DELAY_MS = 10_000
/** 运行中定时检查的间隔 */
const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

// ===== 状态管理 =====

type UpdateStatus = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error' | 'no-update'

let currentStatus: UpdateStatus = 'idle'
let currentInfo: UpdateInfo | null = null
let currentError: string | null = null
let downloadInProgress = false
let installInProgress = false
let installerLaunched = false
let checkInFlight: Promise<{ hasUpdate: boolean; info?: UpdateInfo; error?: string }> | null = null
let restoreInFlight: Promise<void> | null = null

/** 仅测试用：重置下载守卫 */
export function resetDownloadStateForTest(): void {
  downloadInProgress = false
  installInProgress = false
  installerLaunched = false
  checkInFlight = null
  restoreInFlight = null
}

/**
 * 启动下载并立即返回是否启动成功。
 * 并发调用只允许一个下载任务；完成/失败/进度一律走事件推送。
 */
export function beginDownloadOnce(start: () => Promise<void>): boolean {
  if (downloadInProgress) return false
  downloadInProgress = true
  void start().finally(() => { downloadInProgress = false })
  return true
}

function sendStatusToRenderer(status: UpdateStatus, info?: UpdateInfo | null, error?: string) {
  currentStatus = status
  currentInfo = info ?? null
  currentError = error ?? null

  const windows = BrowserWindow.getAllWindows()
  for (const win of windows) {
    win.webContents.send('update:status-changed', { status, info: info ?? undefined, error })
  }
}

function sendProgressToRenderer(progress: UpdateProgressInfo) {
  const windows = BrowserWindow.getAllWindows()
  for (const win of windows) {
    win.webContents.send('update:download-progress', { progress })
  }
}

function releaseWindowPreparation(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('update:prepare-finished')
    }
  }
}

// ===== 版本比较（SemVer + prerelease） =====

export function parseSemver(v: string): { main: [number, number, number]; pre: Array<string | number> } | null {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!m) return null
  const pre = m[4] ? m[4].split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s)) : []
  return { main: [+m[1], +m[2], +m[3]], pre }
}

/** a > b 返回正、a < b 返回负、相等返回 0 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) {
    if (pa.main[i] !== pb.main[i]) return pa.main[i] - pb.main[i]
  }
  // prerelease：无 pre（正式版）> 有 pre
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x - y
    } else if (typeof x === 'number') return -1
    else if (typeof y === 'number') return 1
    else {
      const c = x.localeCompare(y)
      if (c !== 0) return c
    }
  }
  return 0
}

// ===== GitHub 检查 =====

interface GitHubAsset {
  name: string
  browser_download_url: string
  digest: string | null
  size: number
}
interface GitHubRelease {
  tag_name: string
  prerelease: boolean
  draft: boolean
  published_at: string
  body: string | null
  assets: GitHubAsset[]
}

type UpdateChannel = NonNullable<GlobalConfig['updateChannel']>

/** 首次读取将旧版本的渠道偏好写入配置；损坏配置保留原件并只在内存中回退。 */
function readUpdateChannel(currentVersion: string): UpdateChannel {
  const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
  if (config.updateChannel === 'stable' || config.updateChannel === 'beta' || config.updateChannel === 'alpha') {
    return config.updateChannel
  }
  const channel: UpdateChannel = currentVersion.includes('-alpha') ? 'alpha'
    : currentVersion.includes('-') ? 'beta' : 'stable'
  try {
    if (fs.existsSync(GLOBAL_CONFIG_PATH)) JSON.parse(fs.readFileSync(GLOBAL_CONFIG_PATH, 'utf8'))
    writeJsonFile(GLOBAL_CONFIG_PATH, { ...config, updateChannel: channel })
  } catch (error) {
    logger.error('Update', safeErrorMessage(error))
  }
  return channel
}

async function fetchReleases(): Promise<GitHubRelease[]> {
  const res = await fetch(`${GITHUB_API_RELEASES}?per_page=30`, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
  return (await res.json()) as GitHubRelease[]
}

/**
 * 按用户订阅渠道在 release 中找带有效安装包的更高版本。
 * 返回更新目标 + 其 Installer.exe 资产；无可更新 / 缺安装包 → null。
 */
export function findUpdate(
  currentVersion: string, releases: GitHubRelease[], channel: UpdateChannel,
): { release: GitHubRelease; installer: GitHubAsset } | null {
  const candidates = releases
    .filter(r => {
      if (r.draft) return false
      const version = r.tag_name.replace(/^v/, '')
      const isStable = !r.prerelease && !version.includes('-')
      const isBeta = r.prerelease && /-beta(?:\.|$)/.test(version)
      const isAlpha = r.prerelease && /-alpha(?:\.|$)/.test(version)
      return channel === 'stable' ? isStable : channel === 'beta' ? isStable || isBeta : isAlpha
    })
    .filter((r) => compareSemver(r.tag_name.replace(/^v/, ''), currentVersion) > 0)
    .sort((a, b) => compareSemver(b.tag_name.replace(/^v/, ''), a.tag_name.replace(/^v/, '')))
  if (candidates.length === 0) return null
  for (const release of candidates) {
    const installer = selectLegacyInstaller(release.tag_name.replace(/^v/, ''), release.assets)
    if (installer) return { release, installer }
  }
  return null
}

function toUpdateInfo(release: GitHubRelease, installer: GitHubAsset): UpdateInfo {
  return {
    version: release.tag_name.replace(/^v/, ''),
    releaseDate: release.published_at,
    releaseNotes: release.body ?? undefined,
    files: [{ url: installer.browser_download_url, size: installer.size, digest: installer.digest ?? undefined }],
  }
}

// ===== 下载 =====

function readProxyConfig(): GlobalConfig['proxy'] {
  try {
    return readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG).proxy
  } catch {
    return undefined
  }
}

async function downloadInstaller(
  info: UpdateInfo,
  onProgress: (p: UpdateProgressInfo) => void,
  signal?: AbortSignal,
): Promise<string> {
  const file = info.files[0]
  if (!file) throw new Error('无下载文件')
  const asset = { name: `NovelForge-${info.version}-Installer.exe`, browser_download_url: file.url,
    size: file.size, digest: file.digest ?? null }
  if (!selectLegacyInstaller(info.version, [asset])) throw new Error('待下载资产身份无效')
  const destPath = path.join(UPDATE_DIR, asset.name)
  await recordPendingInstaller(UPDATE_DIR, info.version, asset)

  const transport = createElectronTransport()
  const candidates = buildPathCandidates(readProxyConfig())

  // 测速选路（与模型下载同源）：串行探测，避免并发抢带宽
  const probes = []
  for (const p of candidates) {
    probes.push({ path: p, bytesPerSec: await probePath(transport, file.url, p) })
  }
  const paths = rankPaths(probes)

  const res = await downloadBlob(transport, {
    url: file.url,
    destPath,
    digest: file.digest,
    paths,
    expectedSize: file.size,
    signal,
    onProgress: (p) => {
      const total = p.total ?? file.size
      const percent = total > 0 ? Math.round((p.completed / total) * 100) : 0
      onProgress({ percent, bytesPerSecond: p.bytesPerSec ?? 0, total, transferred: p.completed })
    },
  })
  if (!res.success) throw new Error(res.error ?? '下载失败')
  await recordVerifiedInstaller(UPDATE_DIR, info.version, asset, destPath)
  return destPath
}

// ===== 安装 =====

/** 只启动固定缓存路径的独立更新器；发布元数据不能决定命令路径。 */
function runInstaller(restoreConnection: () => void, version: string, digest: string): Promise<void> {
  if (!fs.existsSync(LAUNCH_INSTALLER_PATH)) {
    throw new Error(`安装包不存在: ${LAUNCH_INSTALLER_PATH}`)
  }
  // 更新器从安装目录复制到用户缓存后运行，旧安装目录才能在进程存活期间被覆盖。
  const digestHex = digest.startsWith('sha256:') ? digest.slice(7) : digest
  if (!/^[a-f0-9]{64}$/i.test(digestHex)) throw new Error('安装包散列格式无效')
  const bundledUpdater = path.join(process.resourcesPath ?? path.join(process.cwd(), 'build', 'generated'), UPDATER_NAME)
  const source = fs.readFileSync(bundledUpdater)
  if (source.length === 0 || !fs.statSync(bundledUpdater).isFile()) throw new Error('独立更新器文件无效')
  const temporary = `${LAUNCH_UPDATER_PATH}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temporary, source, { flag: 'wx' })
    const copied = fs.readFileSync(temporary)
    if (createHash('sha256').update(source).digest('hex') !== createHash('sha256').update(copied).digest('hex')) {
      throw new Error('独立更新器复制校验失败')
    }
    fs.rmSync(LAUNCH_UPDATER_PATH, { force: true })
    fs.renameSync(temporary, LAUNCH_UPDATER_PATH)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
  return new Promise((resolve, reject) => {
    // 独立更新器只接收身份参数；它自行复核固定缓存安装包并在安装完成后重启新版。
    const child = spawn(LAUNCH_UPDATER_PATH,
      [`--sha256=${digestHex}`, `--version=${version}`, `--old-pid=${process.pid}`],
      { detached: true, stdio: 'ignore', windowsHide: false })
    let spawned = false
    child.once('spawn', () => {
      spawned = true
      installerLaunched = true
      child.unref()
      resolve()
    })
    child.once('error', (err) => {
      installerLaunched = false
      logger.error('Update', t('log.update.installFailed').replace('{err}', err.message))
      reject(err)
    })
    child.once('exit', () => {
      if (!spawned) return
      installerLaunched = false
      // 更新器提前退出且旧应用仍在运行时，先恢复数据库连接，再允许窗口继续写入。
      if (BrowserWindow.getAllWindows().some(win => !win.isDestroyed())) {
        try { restoreConnection() } catch (error) {
          sendStatusToRenderer('error', null, safeErrorMessage(error))
          // 连接无法恢复时关闭旧进程，让下次启动按正常项目打开流程重建连接。
          app.quit()
          return
        }
      }
      setLearningInstallPreparing(false)
      releaseWindowPreparation()
    })
  })
}

// ===== 检查 / 下载 / 安装 流程 =====

function runCheck(manual = false): Promise<{ hasUpdate: boolean; info?: UpdateInfo; error?: string }> {
  // 多窗口和定时检查共用同一次请求；下载、安装期间不改写当前目标。
  if (checkInFlight) return checkInFlight
  if (downloadInProgress || installInProgress || installerLaunched || currentStatus === 'downloaded') {
    return Promise.resolve({ hasUpdate: Boolean(currentInfo), info: currentInfo ?? undefined })
  }
  checkInFlight = checkOnce(manual).finally(() => { checkInFlight = null })
  return checkInFlight
}

async function checkOnce(manual: boolean): Promise<{ hasUpdate: boolean; info?: UpdateInfo; error?: string }> {
  try {
    if (restoreInFlight) await restoreInFlight
    if (currentStatus === 'downloaded') return { hasUpdate: true, info: currentInfo ?? undefined }
    if (process.platform !== 'win32' || process.arch !== 'x64') {
      sendStatusToRenderer('no-update')
      return { hasUpdate: false }
    }
    const currentVersion = app.getVersion()
    const channel = readUpdateChannel(currentVersion)
    if (channel === 'alpha' && !manual) return { hasUpdate: false }
    sendStatusToRenderer('checking')
    const releases = await fetchReleases()
    const found = findUpdate(currentVersion, releases, channel)
    if (downloadInProgress || installInProgress || installerLaunched) {
      return { hasUpdate: Boolean(currentInfo), info: currentInfo ?? undefined }
    }
    if (!found) {
      sendStatusToRenderer('no-update')
      return { hasUpdate: false }
    }
    const info = toUpdateInfo(found.release, found.installer)
    logger.info('Update', t('log.update.available').replace('{version}', info.version))
    sendStatusToRenderer('available', info)
    return { hasUpdate: true, info }
  } catch (err) {
    const msg = safeErrorMessage(err)
    if (!downloadInProgress && !installInProgress) sendStatusToRenderer('error', null, msg)
    return { hasUpdate: false, error: msg }
  }
}

/** 启动时优先恢复重验通过的安装包；部分文件仅恢复下载入口，不冒充 ready。 */
async function restoreDownloadedState(): Promise<void> {
  if (process.platform !== 'win32' || process.arch !== 'x64') return
  const receipt = await readVerifiedInstaller(UPDATE_DIR)
  if (receipt && compareSemver(receipt.version, app.getVersion()) > 0) {
    sendStatusToRenderer('downloaded', {
      version: receipt.version, releaseDate: '',
      files: [{ url: receipt.url, size: receipt.size, digest: receipt.digest }],
    })
    return
  }
  const pending = await readPendingInstaller(UPDATE_DIR)
  if (pending && compareSemver(pending.version, app.getVersion()) > 0) {
    sendStatusToRenderer('available', {
      version: pending.version, releaseDate: '',
      files: [{ url: pending.url, size: pending.size, digest: pending.digest }],
    })
  }
}

/** 只接受目标窗口的顶层 webContents 对其本次随机令牌的回复。 */
async function prepareForUpdate(): Promise<'ready' | 'dirty' | 'busy' | 'timeout'> {
  const windows = BrowserWindow.getAllWindows().filter(win => !win.isDestroyed() && !win.webContents.isDestroyed())
  if (windows.length === 0) return 'timeout'
  const readiness = await awaitWindowReadiness(
    windows.map(win => ({ id: win.webContents.id, request: requestId => {
      win.webContents.send('update:prepare-request', { requestId })
    } })),
    accept => {
      const listener = (event: Electron.IpcMainEvent, response: PreparationResponse) => {
        if (event.senderFrame?.parent !== null || !response || typeof response.requestId !== 'string' ||
          !['ready', 'dirty', 'busy'].includes(response.readiness)) return
        accept({ senderId: event.sender.id, requestId: response.requestId, readiness: response.readiness })
      }
      ipcMain.on('update:prepare-response', listener)
      return () => ipcMain.removeListener('update:prepare-response', listener)
    },
  )
  return readiness === 'ready' && !await prepareFileProjectForUpdate() ? 'dirty' : readiness
}

function preparationError(readiness: Awaited<ReturnType<typeof prepareForUpdate>>): string | null {
  if (readiness === 'ready') return null
  return readiness === 'dirty' ? t('update.prepareDirty')
    : readiness === 'busy' ? t('update.prepareBusy') : t('update.prepareTimeout')
}

// ===== 卸载 =====

async function triggerUninstall(): Promise<{ success: boolean; error?: string }> {
  try {
    const appDir = path.dirname(app.getPath('exe'))
    const uninstallerPath = path.join(appDir, 'Uninstall NovelForge.exe')
    if (!fs.existsSync(uninstallerPath)) {
      return { success: false, error: t('update.uninstallerMissing').replace('{path}', () => uninstallerPath) }
    }
    await new Promise<void>((resolve, reject) => {
      // 安装目录可能包含空格或特殊字符；直接以可执行路径启动，不拼接命令行。
      const child = spawn(uninstallerPath, [], { detached: true, stdio: 'ignore', windowsHide: true })
      child.once('spawn', () => { child.unref(); resolve() })
      child.once('error', reject)
    })
    setTimeout(() => { app.quit() }, 500)
    return { success: true }
  } catch (err) {
    logger.error('Uninstall', t('log.uninstall.launchFailed').replace('{err}', () => safeErrorMessage(err)))
    return { success: false, error: t('update.uninstallFailed').replace('{error}', () => safeErrorMessage(err)) }
  }
}

function cleanUserData(): { success: boolean; error?: string } {
  try {
    const legacyHome = path.join(os.homedir(), '.vela')
    const targets = [NOVELFORGE_HOME, legacyHome]
    const cleanedDirs: string[] = []
    for (const dir of targets) {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true })
        cleanedDirs.push(dir)
      }
    }
    if (cleanedDirs.length > 0) {
      logger.info('Uninstall', t('log.uninstall.cleanedUserData').replace('{path}', cleanedDirs.join(', ')))
    }
    return { success: true }
  } catch (err) {
    return { success: false, error: `清理用户数据失败: ${String(err)}` }
  }
}

function openReleasesPage(): void {
  shell.openExternal('https://github.com/LunaRime/novelforge/releases')
}

async function confirmDestructive(message: string, title: string): Promise<boolean> {
  const win = BrowserWindow.getFocusedWindow()
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: [t('dialog.buttons.cancel'), t('dialog.buttons.ok')],
    defaultId: 0,
    cancelId: 0,
    title,
    message,
  }
  const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return response === 1
}

// ===== 注册 IPC =====

export function registerUpdateController(): void {
  restoreInFlight = restoreDownloadedState().catch(err => {
    logger.error('Update', safeErrorMessage(err))
  }).finally(() => { restoreInFlight = null })
  guardedHandle('update:check', async () => runCheck(true))

  guardedHandle('update:download', async () => {
    const info = currentInfo
    if (!info || checkInFlight || installInProgress || installerLaunched || currentStatus === 'downloaded' ||
      process.platform !== 'win32' || process.arch !== 'x64') {
      return { success: false, error: t('status.noUpdateInfo') }
    }
    const started = beginDownloadOnce(async () => {
      sendStatusToRenderer('downloading', info)
      try {
        await downloadInstaller(info, sendProgressToRenderer)
        sendStatusToRenderer('downloaded', info)
      } catch (err) {
        const msg = safeErrorMessage(err)
        sendStatusToRenderer('error', null, msg)
      }
    })
    if (!started) return { success: false, error: 'already-downloading' }
    return { success: true }
  })

  guardedHandle('update:install', async () => {
    if (downloadInProgress || installInProgress || installerLaunched || checkInFlight) {
      return { success: false, error: t('status.noInstaller') }
    }
    installInProgress = true
    let connectionRestoreFailed = false
    try {
      if (restoreInFlight) await restoreInFlight
      if (process.platform !== 'win32' || process.arch !== 'x64') {
        return { success: false, error: t('status.noInstaller') }
      }
      // 安装前重新读取并散列实际文件；仅存在同名文件不能获得安装资格。
      const receipt = await readVerifiedInstaller(UPDATE_DIR)
      if (!receipt || compareSemver(receipt.version, app.getVersion()) <= 0 ||
        (currentInfo && receipt.version !== currentInfo.version)) {
        const error = t('status.noInstaller')
        // 缓存失效后不可继续显示“已下载”，否则检查入口会被该状态永久拦截。
        if (currentStatus === 'downloaded') sendStatusToRenderer('error', null, error)
        return { success: false, error }
      }
      setLearningInstallPreparing(true)
      const readiness = await prepareForUpdate()
      const blocked = preparationError(readiness)
      if (blocked) {
        setLearningInstallPreparing(false)
        releaseWindowPreparation()
        return { success: false, error: blocked }
      }
      // 等待窗口回执后再复核一次；屏障期间文件可能被外部进程改动。
      const lastReceipt = await readVerifiedInstaller(UPDATE_DIR)
      if (!lastReceipt || lastReceipt.version !== receipt.version || lastReceipt.digest !== receipt.digest ||
        lastReceipt.size !== receipt.size || lastReceipt.url !== receipt.url) {
        setLearningInstallPreparing(false)
        releaseWindowPreparation()
        const error = t('status.noInstaller')
        // 准备期间缓存被改动时也要解除“已下载”状态，允许重新检查与下载。
        if (currentStatus === 'downloaded') sendStatusToRenderer('error', null, error)
        return { success: false, error }
      }
      await stageVerifiedInstaller(UPDATE_DIR, lastReceipt)
      // 复制与复验可能耗时；再次检查新窗口及在途写入，失败时不启动更新器。
      const finalBlocked = preparationError(await prepareForUpdate())
      if (finalBlocked) {
        setLearningInstallPreparing(false)
        releaseWindowPreparation()
        return { success: false, error: finalBlocked }
      }
      // 先生成并校验 SQLite 一致性副本；失败时不登记安装尝试，也不启动安装器。
      const { prepareProjectSnapshotForUpdate } = await import('../update/project-snapshot-adapter')
      const projectSnapshot = await prepareProjectSnapshotForUpdate()
      // 副本和安装尝试均先落盘，断电后仍能分辨“已启动更新器”与“新版已启动”。
      const attempt = await beginUpdateAttempt(UPDATE_DIR, app.getVersion(), lastReceipt.version, lastReceipt.digest,
        projectSnapshot ?? undefined)
      const database = await import('../database')
      const openProjectPath = database.getCurrentProjectPath()
      const openProjectDb = database.getProjectDb()
      let closedForUpdate = false
      const restoreConnection = () => {
        if (!closedForUpdate || !openProjectPath) return
        if (database.getProjectDb() || database.getCurrentProjectPath()) {
          throw new Error('project-changed-after-update-close')
        }
        database.initProjectDatabase(openProjectPath)
        closedForUpdate = false
      }
      try {
        if (projectSnapshot && (openProjectPath !== projectSnapshot.projectPath || !openProjectDb)) {
          throw new Error('project-changed-before-update-close')
        }
        // 严格检查同一连接的 WAL checkpoint，并等待向量连接关闭后才启动更新器。
        await database.closeProjectDatabaseForUpdate(openProjectPath, openProjectDb)
        closedForUpdate = Boolean(openProjectDb)
        await runInstaller(restoreConnection, lastReceipt.version, lastReceipt.digest)
      } catch (error) {
        if (!database.getProjectDb() && openProjectPath) {
          closedForUpdate = true
          try { restoreConnection() } catch (restoreError) {
            logger.error('Update', `数据库连接恢复失败: ${safeErrorMessage(restoreError)}`)
            connectionRestoreFailed = true
            app.quit()
            throw restoreError
          }
        }
        await advanceUpdateAttempt(UPDATE_DIR, attempt.attemptId, 'launch-failed').catch(markError => {
          logger.error('Update', safeErrorMessage(markError))
        })
        throw error
      }
      // 等“已启动”回执写入结束再回复；写失败只记日志，更新器已启动，不能假称可撤销。
      await advanceUpdateAttempt(UPDATE_DIR, attempt.attemptId, 'launched').catch(error => {
        logger.error('Update', safeErrorMessage(error))
      })
      // 更新器提前退出时保留旧窗口，由退出回调恢复数据库连接。
      setTimeout(() => {
        if (installerLaunched) app.quit()
      }, 500)
      return { success: true }
    } catch (err) {
      if (!connectionRestoreFailed) {
        setLearningInstallPreparing(false)
        releaseWindowPreparation()
      }
      return { success: false, error: safeErrorMessage(err) }
    } finally {
      installInProgress = false
    }
  })

  guardedHandle('update:get-version', () => ({
    currentVersion: app.getVersion(),
    appName: app.getName(),
  }))

  guardedHandle('update:get-status', () => ({
    status: currentStatus,
    info: currentInfo ?? undefined,
    error: currentError ?? undefined,
  }))

  let rendererReadyInFlight: Promise<{ acknowledged: boolean }> | null = null
  guardedHandle('update:renderer-ready', () => {
    // 多窗口和项目入口可能同时回报启动；共享一次写入，避免旧阶段覆盖 project-ready。
    if (rendererReadyInFlight) return rendererReadyInFlight
    rendererReadyInFlight = (async () => {
      try {
        const attempt = await readUpdateAttempt(UPDATE_DIR)
        if (!attempt || app.getVersion() !== attempt.targetVersion) return { acknowledged: false }
        if (attempt.phase === 'renderer-ready' || attempt.phase === 'project-ready') return { acknowledged: true }
        if (attempt.phase !== 'launching' && attempt.phase !== 'launched') return { acknowledged: false }
        await advanceUpdateAttempt(UPDATE_DIR, attempt.attemptId, 'renderer-ready')
        return { acknowledged: true }
      } finally {
        rendererReadyInFlight = null
      }
    })()
    return rendererReadyInFlight
  })

  guardedHandle('update:project-ready', async (_event, projectPath: string) => {
    const attempt = await readUpdateAttempt(UPDATE_DIR)
    if (!attempt || attempt.phase !== 'renderer-ready' || !attempt.projectSnapshot ||
      app.getVersion() !== attempt.targetVersion || projectPath !== attempt.projectSnapshot.projectPath) {
      return { acknowledged: false }
    }
    // 作品打开入口已经完成迁移与渲染层任务恢复；主进程独立核对同一连接的健康状态。
    const { getCurrentProjectPath, getProjectDb } = await import('../database')
    const db = getProjectDb()
    if (!db || getCurrentProjectPath() !== projectPath || db.pragma('quick_check', { simple: true }) !== 'ok') {
      return { acknowledged: false }
    }
    await advanceUpdateAttempt(UPDATE_DIR, attempt.attemptId, 'project-ready')
    return { acknowledged: true }
  })

  guardedHandle('update:get-recovery', async () => {
    const attempt = await readUpdateAttempt(UPDATE_DIR)
    return { available: Boolean(attempt?.projectSnapshot), fromVersion: attempt?.projectSnapshot ? attempt.fromVersion : undefined }
  })

  guardedHandle('update:export-snapshot', async event => {
    const attempt = await readUpdateAttempt(UPDATE_DIR)
    const snapshot = attempt?.projectSnapshot
    if (!snapshot) return { status: 'unavailable' as const }
    try {
      const win = BrowserWindow.fromWebContents(event.sender)
      const options: Electron.OpenDialogOptions = {
        title: t('update.snapshotChooseFolder'), properties: ['openDirectory', 'createDirectory'],
      }
      const selected = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      if (selected.canceled || selected.filePaths.length !== 1) return { status: 'cancelled' as const }
      // 文件夹可能经由联接/符号链接指回作品；用实际路径判断，避免恢复文件混入原项目。
      const projectRoot = await fs.promises.realpath(snapshot.projectPath)
        .catch(() => path.resolve(snapshot.projectPath))
      const exportRoot = await fs.promises.realpath(selected.filePaths[0])
      const relative = path.relative(projectRoot, exportRoot)
      if (!relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
        return { status: 'invalid-directory' as const }
      }
      const { exportVerifiedProjectSnapshot } = await import('../update/project-snapshot-adapter')
      const filePath = await exportVerifiedProjectSnapshot(snapshot, exportRoot)
      return { status: 'exported' as const, filePath }
    } catch (error) {
      logger.error('Update', `快照导出失败: ${safeErrorMessage(error)}`)
      return { status: 'failed' as const }
    }
  })

  // ---- 卸载 ----

  guardedHandle('uninstall:trigger', async () => {
    const ok = await confirmDestructive(t('settings.uninstallConfirmMsg'), t('settings.uninstall'))
    if (!ok) return { success: false, error: t('status.cancelled') }
    return await triggerUninstall()
  })

  guardedHandle('uninstall:clean-user-data', async () => {
    const ok = await confirmDestructive(t('settings.cleanUserDataConfirmMsg'), t('settings.cleanUserData'))
    if (!ok) return { success: false, error: t('status.cancelled') }
    return cleanUserData()
  })

  // ---- 辅助 ----
  guardedHandle('update:open-releases', () => {
    openReleasesPage()
    return { success: true }
  })

  // ===== 自动检查：启动延迟 + 运行中定时（发布推送到用户） =====
  // 首次检查延迟，避免拖慢启动；失败静默（下次定时再试），不打扰用户
  setTimeout(() => { void runCheck() }, STARTUP_CHECK_DELAY_MS)
  setInterval(() => { void runCheck() }, PERIODIC_CHECK_INTERVAL_MS)

  logger.info('Update', t('log.ipc.updateRegistered'))
}
