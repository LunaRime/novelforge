import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const created: string[] = []
const { normalizeInstallerManifest } = createRequire(import.meta.url)('./update-manifest.cjs') as {
  normalizeInstallerManifest: (dir: string, version: string) => void
}
const { verifyUpdateAssets } = createRequire(import.meta.url)('./verify-update-assets.cjs') as {
  verifyUpdateAssets: (dir: string, root: string) => Promise<{ version: string; kind: string }>
}
const { generateUpdateAssetManifest, verifyGeneratedUpdateAssetManifest } = createRequire(import.meta.url)('./generate-update-assets.cjs') as {
  generateUpdateAssetManifest: (dir: string, root: string) => Promise<{ platform: string; arch: string; channel: string; assets: Array<{ name: string }> }>
  verifyGeneratedUpdateAssetManifest: (dir: string, root: string) => Promise<unknown>
}
afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('更新资产清单核对', () => {
  it('生成显式平台与渠道清单，并拒绝元数据变化', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nf-platform-assets-'))
    created.push(root)
    const version = '0.1.9-beta.1'
    const dir = path.join(root, 'beta', version)
    const name = `NovelForge-${version}-Installer.exe`
    const installerDir = path.join(dir, `NovelForge-${version}-Installer`)
    await mkdir(installerDir, { recursive: true })
    const bytes = Buffer.from('beta installer')
    const sha512 = createHash('sha512').update(bytes).digest('base64')
    await writeFile(path.join(installerDir, name), bytes)
    await writeFile(path.join(installerDir, `${name}.blockmap`), 'blockmap')
    await writeFile(path.join(dir, `NovelForge-${version}-Portable.7z`), 'portable')
    const metadataPath = path.join(dir, 'beta.yml')
    await writeFile(metadataPath, `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${name}\nsha512: ${sha512}\n`)
    const manifest = await generateUpdateAssetManifest(dir, root)
    expect(manifest).toMatchObject({ platform: 'win32', arch: 'x64', channel: 'beta' })
    expect(manifest.assets.map(asset => asset.name)).toContain('beta.yml')
    await expect(verifyGeneratedUpdateAssetManifest(dir, root)).resolves.toEqual(manifest)
    await writeFile(metadataPath, (await readFile(metadataPath, 'utf8')) + '# changed\n')
    await expect(verifyGeneratedUpdateAssetManifest(dir, root)).rejects.toThrow('不一致')
  })

  it('beta 构建使用 beta.yml，不把 latest.yml 当作公测元数据', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nf-beta-assets-'))
    created.push(root)
    const version = '0.1.8-beta.1'
    const dir = path.join(root, 'beta', version)
    const name = `NovelForge-${version}-Installer.exe`
    const installerDir = path.join(dir, `NovelForge-${version}-Installer`)
    await mkdir(installerDir, { recursive: true })
    const bytes = Buffer.from('beta installer')
    const digest = createHash('sha512').update(bytes).digest('base64')
    await writeFile(path.join(installerDir, name), bytes)
    await writeFile(path.join(installerDir, `${name}.blockmap`), 'blockmap')
    await writeFile(path.join(dir, `NovelForge-${version}-Portable.7z`), 'portable')
    await writeFile(path.join(dir, 'latest.yml'),
      `version: ${version}\nfiles:\n  - url: old.exe\n    sha512: ${digest}\n    size: ${bytes.length}\npath: old.exe\nsha512: ${digest}\n`)
    normalizeInstallerManifest(dir, version)
    expect(await readFile(path.join(dir, 'beta.yml'), 'utf8')).toContain(`path: ${name}`)
    await expect(verifyUpdateAssets(dir, root)).resolves.toMatchObject({ version, kind: 'beta' })
  })

  it('修正 builder 默认名称前先核对同一安装包的散列与字节数', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nf-manifest-'))
    created.push(root)
    const version = '0.1.8'
    const name = `NovelForge-${version}-Installer.exe`
    const installerDir = path.join(root, `NovelForge-${version}-Installer`)
    await mkdir(installerDir, { recursive: true })
    const bytes = Buffer.from('installer bytes')
    const sha512 = createHash('sha512').update(bytes).digest('base64')
    await writeFile(path.join(installerDir, name), bytes)
    const manifestPath = path.join(root, 'latest.yml')
    const manifest = `version: ${version}\nfiles:\n  - url: novelforge-setup-0.1.8.exe\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: novelforge-setup-0.1.8.exe\nsha512: ${sha512}\n`
    await writeFile(manifestPath, manifest)
    normalizeInstallerManifest(root, version)
    const corrected = await readFile(manifestPath, 'utf8')
    expect(corrected).toContain(`  - url: ${name}`)
    expect(corrected).toContain(`path: ${name}`)
    await writeFile(manifestPath, manifest.replace(sha512, 'invalid'))
    expect(() => normalizeInstallerManifest(root, version)).toThrow()
    expect(await readFile(manifestPath, 'utf8')).toContain('invalid')
  })

  it('只接受与安装包实际字节一致的 latest.yml', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nf-assets-'))
    created.push(root)
    const version = '0.1.8'
    const dir = path.join(root, 'stable', version)
    const name = `NovelForge-${version}-Installer.exe`
    const installerDir = path.join(dir, `NovelForge-${version}-Installer`)
    await mkdir(installerDir, { recursive: true })
    const bytes = Buffer.from('installer bytes')
    const sha512 = createHash('sha512').update(bytes).digest('base64')
    await writeFile(path.join(installerDir, name), bytes)
    await writeFile(path.join(installerDir, `${name}.blockmap`), 'blockmap')
    await writeFile(path.join(dir, `NovelForge-${version}-Portable.7z`), 'portable')
    const manifest = `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${name}\nsha512: ${sha512}\n`
    const manifestPath = path.join(dir, 'latest.yml')
    await writeFile(manifestPath, manifest)
    await expect(verifyUpdateAssets(dir, root)).resolves.toMatchObject({ version, kind: 'stable' })
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), 'nf-other-assets-'))
    created.push(outsideRoot)
    await expect(verifyUpdateAssets(dir, outsideRoot)).rejects.toThrow('必须位于')
    await writeFile(manifestPath, manifest.replace(`size: ${bytes.length}`, 'size: 1'))
    await expect(verifyUpdateAssets(dir, root)).rejects.toThrow()
  })
})
