#!/usr/bin/env node
/** 从同次构建的 Windows 四件资产生成平台/渠道清单；发布签名另行验收。 */
const { createHash, randomUUID } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { readFile, realpath, rename, unlink, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { verifyUpdateAssets } = require('./verify-update-assets.cjs')

async function metadataAsset(file) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  let size = 0
  for await (const bytes of createReadStream(file)) {
    size += bytes.length
    sha256.update(bytes)
    sha512.update(bytes)
  }
  if (size < 1) throw new Error('渠道元数据为空')
  return { name: path.basename(file), size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') }
}

async function expectedManifest(dir, root) {
  const verified = await verifyUpdateAssets(dir, root)
  const directory = await realpath(dir)
  const yml = await metadataAsset(path.join(directory, verified.kind === 'beta' ? 'beta.yml' : 'latest.yml'))
  return { directory, manifest: {
    formatVersion: 1, appId: 'com.novelforge.ide', platform: 'win32', arch: 'x64', packageKind: 'nsis',
    channel: verified.kind, version: verified.version, assets: [...verified.assets, yml],
  } }
}

async function generateUpdateAssetManifest(dir, root) {
  const { directory, manifest } = await expectedManifest(dir, root)
  const temporary = path.join(directory, `update-assets.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    await rename(temporary, path.join(directory, 'update-assets.json'))
  } finally { await unlink(temporary).catch(() => {}) }
  return manifest
}

async function verifyGeneratedUpdateAssetManifest(dir, root) {
  const { directory, manifest } = await expectedManifest(dir, root)
  const actual = JSON.parse(await readFile(path.join(directory, 'update-assets.json'), 'utf8'))
  if (JSON.stringify(actual) !== JSON.stringify(manifest)) throw new Error('平台/渠道清单与当前资产不一致')
  return manifest
}

module.exports = { generateUpdateAssetManifest, verifyGeneratedUpdateAssetManifest }

if (require.main === module) {
  // 命令行只使用当前 package 版本，不接受外部目录参数。
  const root = path.resolve(__dirname, '..', 'release')
  const version = require('../package.json').version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version)) {
    throw new Error('平台/渠道清单只支持 stable/beta 版本')
  }
  const dir = path.join(root, version.includes('-beta.') ? 'beta' : 'stable', version)
  generateUpdateAssetManifest(dir, root).then(() => verifyGeneratedUpdateAssetManifest(dir, root))
    .then(manifest => process.stdout.write(`已核对 ${manifest.platform}/${manifest.arch}/${manifest.channel} ${manifest.version}\n`))
    .catch(error => { console.error(error); process.exitCode = 1 })
}
