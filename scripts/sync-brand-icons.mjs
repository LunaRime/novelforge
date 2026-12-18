#!/usr/bin/env node
// 使用同一份矢量原稿生成桌面图标及站点图标。执行前用 Playwright 安装 Chromium。
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const root = resolve(import.meta.dirname, '..')
const out = join(root, 'build')
const source = readFileSync(join(root, 'docs/ui-redesign-v3/logos/threadwren.svg'))
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
const images = new Map()
try {
  const page = await browser.newPage()
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    const url = await page.evaluate(async ({ svg, size }) => {
      const image = new Image()
      image.src = 'data:image/svg+xml;base64,' + svg
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0, size, size)
      return canvas.toDataURL()
    }, { svg: source.toString('base64'), size })
    images.set(size, Buffer.from(url.split(',')[1], 'base64'))
  }
} finally { await browser.close() }

const loadPng = size => images.get(size)
const master = loadPng(1024)
writeFileSync(join(out, 'icon.png'), master)
writeFileSync(join(root, 'site/assets/threadwren.png'), loadPng(128))

// ICO 每项指向独立 PNG，宽高字段为 0 表示 256 像素。
const sizes = [...images.keys()].filter(size => size <= 256)
const icoCount = sizes.length
const directory = Buffer.alloc(6 + icoCount * 16)
directory.writeUInt16LE(1, 2)
directory.writeUInt16LE(icoCount, 4)
let cursor = directory.length
for (const [index, size] of sizes.entries()) {
  const pos = 6 + index * 16
  directory[pos] = directory[pos + 1] = size % 256
  directory.writeUInt16LE(1, pos + 4)
  directory.writeUInt16LE(32, pos + 6)
  directory.writeUInt32LE(loadPng(size).length, pos + 8)
  directory.writeUInt32LE(cursor, pos + 12)
  cursor += loadPng(size).length
}
const ico = Buffer.concat([directory, ...sizes.map(loadPng)])
writeFileSync(join(out, 'icon.ico'), ico)

// macOS：ICNS 是简单容器，条目直接嵌入 PNG（现代 ic07–ic10 全部为 PNG 数据）。
const icnsTypes = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64],
  ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
]
const chunks = icnsTypes.map(([type, size]) => {
  const png = loadPng(size)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(8 + png.length, 0)
  return Buffer.concat([Buffer.from(type, 'ascii'), length, png])
})
const body = Buffer.concat(chunks)
const header = Buffer.alloc(8)
header.write('icns', 0, 4, 'ascii')
header.writeUInt32BE(8 + body.length, 4)
const icns = Buffer.concat([header, body])
writeFileSync(join(out, 'icon.icns'), icns)

// 回读校验：ICNS 魔数、总长、条目类型
if (icns.toString('ascii', 0, 4) !== 'icns' || icns.readUInt32BE(4) !== icns.length) {
  throw new Error('生成的 icon.icns 头部校验失败')
}
let offset = 8
const found = []
while (offset < icns.length) {
  const type = icns.toString('ascii', offset, offset + 4)
  const length = icns.readUInt32BE(offset + 4)
  if (length < 8 || offset + length > icns.length) throw new Error(`ICNS 条目 ${type} 长度非法`)
  found.push(type)
  offset += length
}

console.log(`icon.png   1024x1024  ${master.length} bytes`)
console.log(`icon.ico   ${icoCount} sizes   ${ico.length} bytes`)
console.log(`icon.icns  ${found.join(', ')}  ${icns.length} bytes`)
