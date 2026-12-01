import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  LAUNCH_INSTALLER_NAME, readVerifiedInstaller, recordVerifiedInstaller, selectLegacyInstaller,
  stageVerifiedInstaller,
} from './legacy-package'

const version = '0.1.8-beta.1'
const fileName = `NovelForge-${version}-Installer.exe`
const url = `https://github.com/LunaRime/novelforge/releases/download/v${version}/${fileName}`

describe('旧更新入口的发布资产', () => {
  it('只接受本仓库、精确版本、体积及 SHA-256', () => {
    const asset = { name: fileName, browser_download_url: url, size: 4, digest: `sha256:${'a'.repeat(64)}` }
    expect(selectLegacyInstaller(version, [asset])).toEqual(asset)
    expect(selectLegacyInstaller(version, [{ ...asset, name: '../evil.exe' }])).toBeNull()
    expect(selectLegacyInstaller(version, [{ ...asset, browser_download_url: 'https://evil.example/installer.exe' }])).toBeNull()
    expect(selectLegacyInstaller(version, [{ ...asset, browser_download_url: url.replace('github.com', 'user:pass@github.com') }])).toBeNull()
    expect(selectLegacyInstaller(version, [{ ...asset, digest: null }])).toBeNull()
  })
})

describe('已校验安装包回执', () => {
  it('重启后重验文件；改动字节或回执时拒绝安装', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-update-'))
    const bytes = Buffer.from('safe installer')
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    const asset = { name: fileName, browser_download_url: url, size: bytes.length, digest }
    const packagePath = path.join(home, fileName)
    await writeFile(packagePath, bytes)
    await recordVerifiedInstaller(home, version, asset, packagePath)
    expect(await readVerifiedInstaller(home)).toEqual(expect.objectContaining({ path: packagePath, version }))
    await writeFile(packagePath, 'other installer')
    expect(await readVerifiedInstaller(home)).toBeNull()
    await writeFile(packagePath, bytes)
    const statePath = path.join(home, 'state.json')
    const state = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>
    state.fileName = '../escape.exe'
    await writeFile(statePath, JSON.stringify(state))
    expect(await readVerifiedInstaller(home)).toBeNull()
  })

  it('较新版本可以原子替换已有回执', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-update-'))
    for (const nextVersion of ['0.1.8-beta.1', '0.1.8-beta.2']) {
      const nextName = `NovelForge-${nextVersion}-Installer.exe`
      const bytes = Buffer.from(nextVersion)
      const asset = {
        name: nextName, size: bytes.length,
        digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        browser_download_url: `https://github.com/LunaRime/novelforge/releases/download/v${nextVersion}/${nextName}`,
      }
      const installer = path.join(home, nextName)
      await writeFile(installer, bytes)
      await recordVerifiedInstaller(home, nextVersion, asset, installer)
      expect((await readVerifiedInstaller(home))?.version).toBe(nextVersion)
    }
  })

  it('安装前复制到固定启动路径并再次核验，不接受回执外路径', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'nf-update-'))
    const bytes = Buffer.from('verified installer')
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    const packagePath = path.join(home, fileName)
    await writeFile(packagePath, bytes)
    await recordVerifiedInstaller(home, version,
      { name: fileName, browser_download_url: url, size: bytes.length, digest }, packagePath)
    const receipt = await readVerifiedInstaller(home)
    expect(receipt).not.toBeNull()
    await stageVerifiedInstaller(home, receipt!)
    expect(await readFile(path.join(home, LAUNCH_INSTALLER_NAME))).toEqual(bytes)
    await expect(stageVerifiedInstaller(home, { ...receipt!, path: path.join(home, 'other.exe') }))
      .rejects.toThrow('路径无效')
  })
})
