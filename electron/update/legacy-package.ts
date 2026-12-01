import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/
const SHA256_RE = /^sha256:([a-fA-F0-9]{64})$/

export interface LegacyInstallerAsset {
  name: string
  browser_download_url: string
  size: number
  digest: string | null
}

/** 旧安装器只认精确名称；发布元数据不能决定本机路径或任意下载源。 */
export function selectLegacyInstaller(version: string, assets: LegacyInstallerAsset[]): LegacyInstallerAsset | null {
  if (!VERSION_RE.test(version)) return null
  const name = `NovelForge-${version}-Installer.exe`
  const expectedPath = `/LunaRime/novelforge/releases/download/v${version}/${name}`
  return assets.find(asset => {
    if (asset.name !== name || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      !asset.digest || !SHA256_RE.test(asset.digest)) return false
    try {
      const url = new URL(asset.browser_download_url)
      return url.protocol === 'https:' && url.hostname === 'github.com' &&
        url.username === '' && url.password === '' && url.port === '' &&
        url.pathname === expectedPath && url.search === '' && url.hash === ''
    } catch {
      return false
    }
  }) ?? null
}

interface VerifiedInstallerState {
  formatVersion: 1
  phase: 'ready'
  appId: 'com.novelforge.ide'
  platform: 'win32'
  arch: 'x64'
  packageKind: 'nsis'
  channel: 'stable' | 'beta'
  version: string
  fileName: string
  size: number
  digest: string
  url: string
  verifiedAt: string
}

export interface VerifiedInstaller {
  path: string
  version: string
  size: number
  digest: string
  url: string
}

export interface PendingInstaller {
  version: string
  size: number
  digest: string
  url: string
}

interface PendingInstallerState extends PendingInstaller {
  formatVersion: 1
  appId: 'com.novelforge.ide'
  platform: 'win32'
  arch: 'x64'
  packageKind: 'nsis'
  channel: 'stable' | 'beta'
  fileName: string
}

export const LAUNCH_INSTALLER_NAME = 'NovelForge-Verified-Installer.exe'

/** 下载前写目标身份；重启后只有同目录的实际部分文件能恢复下载入口。 */
export async function recordPendingInstaller(home: string, version: string, asset: LegacyInstallerAsset): Promise<void> {
  if (!selectLegacyInstaller(version, [asset])) throw new Error('待下载资产身份无效')
  const prior = await readPendingInstaller(home)
  if (prior?.version === version && (prior.digest !== asset.digest || prior.size !== asset.size ||
    prior.url !== asset.browser_download_url)) {
    // 同名发布资产的身份改变时，旧前缀不能被下一次请求误当成同一下载继续追加。
    await rm(path.join(home, asset.name), { force: true })
  }
  const state: PendingInstallerState = {
    formatVersion: 1, appId: 'com.novelforge.ide', platform: 'win32', arch: 'x64', packageKind: 'nsis',
    channel: version.includes('-') ? 'beta' : 'stable', version, fileName: asset.name,
    size: asset.size, digest: asset.digest!, url: asset.browser_download_url,
  }
  await mkdir(home, { recursive: true })
  const temporary = path.join(home, `download.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(state), { flag: 'wx' })
    await rename(temporary, path.join(home, 'download.json'))
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

/** 损坏回执、无文件和超大文件一律不可恢复；完整性仍由下载器在 ready 前重验。 */
export async function readPendingInstaller(home: string): Promise<PendingInstaller | null> {
  try {
    const state = JSON.parse(await readFile(path.join(home, 'download.json'), 'utf8')) as Partial<PendingInstallerState>
    if (state.formatVersion !== 1 || state.appId !== 'com.novelforge.ide' ||
      state.platform !== 'win32' || state.arch !== 'x64' || state.packageKind !== 'nsis' ||
      typeof state.version !== 'string' || typeof state.fileName !== 'string' ||
      typeof state.url !== 'string' || typeof state.size !== 'number' ||
      typeof state.digest !== 'string' ||
      state.channel !== (state.version.includes('-') ? 'beta' : 'stable') ||
      !selectLegacyInstaller(state.version, [{ name: state.fileName, browser_download_url: state.url,
        size: state.size, digest: state.digest }])) return null
    const file = await lstat(path.join(home, state.fileName))
    if (!file.isFile() || file.size <= 0 || file.size > state.size) return null
    return { version: state.version, size: state.size, digest: state.digest, url: state.url }
  } catch {
    return null
  }
}

async function fileMatches(filePath: string, size: number, digest: string): Promise<boolean> {
  const expected = SHA256_RE.exec(digest)?.[1]?.toLowerCase()
  const info = await lstat(filePath)
  // 缓存内只允许普通文件，拒绝链接到受控目录外的同名字节。
  if (!expected || !info.isFile() || info.size !== size) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex') === expected
}

/** 下载完成后从磁盘重新核对实际字节，再原子登记待安装回执。 */
export async function recordVerifiedInstaller(
  home: string, version: string, asset: LegacyInstallerAsset, installerPath: string,
): Promise<void> {
  if (!selectLegacyInstaller(version, [asset])) throw new Error('发布资产身份无效')
  if (path.resolve(installerPath) !== path.resolve(home, asset.name)) throw new Error('安装包路径不属于受控目录')
  if (!await fileMatches(installerPath, asset.size, asset.digest!)) throw new Error('安装包字节校验失败')
  const state: VerifiedInstallerState = {
    formatVersion: 1, phase: 'ready', appId: 'com.novelforge.ide', platform: 'win32', arch: 'x64',
    packageKind: 'nsis', channel: version.includes('-') ? 'beta' : 'stable', version,
    fileName: asset.name, size: asset.size, digest: asset.digest!,
    url: asset.browser_download_url, verifiedAt: new Date().toISOString(),
  }
  await mkdir(home, { recursive: true })
  const temporary = path.join(home, `state.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(state), { flag: 'wx' })
    await rename(temporary, path.join(home, 'state.json'))
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

/** 重启后与安装前均复验，损坏状态或缓存只返回不可用，不从文件存在推断 ready。 */
export async function readVerifiedInstaller(home: string): Promise<VerifiedInstaller | null> {
  try {
    const state = JSON.parse(await readFile(path.join(home, 'state.json'), 'utf8')) as VerifiedInstallerState
    if (state.formatVersion !== 1 || state.phase !== 'ready' || state.appId !== 'com.novelforge.ide' ||
      state.platform !== 'win32' || state.arch !== 'x64' || state.packageKind !== 'nsis' ||
      state.channel !== (state.version.includes('-') ? 'beta' : 'stable') ||
      !selectLegacyInstaller(state.version, [{ name: state.fileName, browser_download_url: state.url,
        size: state.size, digest: state.digest }])) return null
    const installerPath = path.join(home, state.fileName)
    return await fileMatches(installerPath, state.size, state.digest)
      ? { path: installerPath, version: state.version, size: state.size, digest: state.digest, url: state.url }
      : null
  } catch {
    return null
  }
}

/** 从已核验回执创建固定启动副本；空间不足或任何散列不一致时保持原包和应用运行。 */
export async function stageVerifiedInstaller(home: string, receipt: VerifiedInstaller): Promise<void> {
  const sourceName = path.basename(receipt.path)
  if (!VERSION_RE.test(receipt.version) || sourceName !== `NovelForge-${receipt.version}-Installer.exe` ||
    path.resolve(receipt.path) !== path.resolve(home, sourceName)) {
    throw new Error('待安装文件路径无效')
  }
  const temporary = path.join(home, `launch.${randomUUID()}.tmp`)
  try {
    await copyFile(path.join(home, sourceName), temporary, fsConstants.COPYFILE_EXCL)
    if (!await fileMatches(temporary, receipt.size, receipt.digest)) throw new Error('待安装副本校验失败')
    await rename(temporary, path.join(home, LAUNCH_INSTALLER_NAME))
    if (!await fileMatches(path.join(home, LAUNCH_INSTALLER_NAME), receipt.size, receipt.digest)) {
      throw new Error('待安装副本校验失败')
    }
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
