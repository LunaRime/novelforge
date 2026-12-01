#!/usr/bin/env node
/**
 * 核对同一次本地构建的 Windows 更新资产；只读文件，不上传或改写发布清单。
 * 用法：node scripts/verify-update-assets.mjs <release/{stable|beta}/{version}>
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const defaultReleaseRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'release')

async function hashes(file) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const bytes of createReadStream(file)) {
    sha256.update(bytes)
    sha512.update(bytes)
  }
  const info = await lstat(file)
  if (!info.isFile() || info.size <= 0) throw new Error(`资产不是非空普通文件：${file}`)
  return { name: path.basename(file), size: info.size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') }
}

/** 先验证真实目录属于 release，再读取资产，避免命令行参数指向仓库外文件。 */
export async function verifyUpdateAssets(inputDir, releaseRoot = defaultReleaseRoot) {
  const root = await realpath(releaseRoot)
  const dir = await realpath(inputDir)
  const relative = path.relative(root, dir)
  const segments = relative.split(path.sep)
  if (segments.length !== 2 || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('更新资产目录必须位于 release/{stable|beta}/{version}')
  }
  const [kind, version] = segments
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[0-9]+)?$/.test(version) ||
    (kind !== 'stable' && kind !== 'beta') || (kind === 'beta') !== version.includes('-beta.')) {
    throw new Error('请传入 release/stable/{version} 或 release/beta/{version} 目录')
  }

  const installerName = `NovelForge-${version}-Installer.exe`
  const assetPaths = [
    path.join(dir, `NovelForge-${version}-Installer`, installerName),
    path.join(dir, `NovelForge-${version}-Installer`, `${installerName}.blockmap`),
    path.join(dir, `NovelForge-${version}-Portable.7z`),
  ]
  const assets = await Promise.all(assetPaths.map(hashes))
  const metadataName = kind === 'beta' ? 'beta.yml' : 'latest.yml'
  const manifestPath = path.join(dir, metadataName)
  if (!(await lstat(manifestPath)).isFile()) throw new Error(`${metadataName} 不是普通文件`)
  const manifest = await readFile(manifestPath, 'utf8')
  // 构建器的渠道元数据只有一份 Windows 安装器；逐项核对两处重复的散列字段。
  const fileUrl = /^\s+- url:\s*(\S+)\s*$/m.exec(manifest)?.[1]
  const fileSha = /^\s+sha512:\s*(\S+)\s*$/m.exec(manifest)?.[1]
  const fileSize = /^\s+size:\s*(\d+)\s*$/m.exec(manifest)?.[1]
  const topPath = /^path:\s*(\S+)\s*$/m.exec(manifest)?.[1]
  const topSha = /^sha512:\s*(\S+)\s*$/m.exec(manifest)?.[1]
  const manifestVersion = /^version:\s*(\S+)\s*$/m.exec(manifest)?.[1]
  if (manifestVersion !== version || fileUrl !== installerName || topPath !== installerName ||
    fileSha !== assets[0].sha512 || topSha !== assets[0].sha512 ||
    Number(fileSize) !== assets[0].size) {
    throw new Error(`${metadataName} 与同次构建的安装包名称、字节数或 SHA-512 不一致`)
  }
  return { version, kind, assets }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyUpdateAssets(process.argv[2] ?? '')
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}
