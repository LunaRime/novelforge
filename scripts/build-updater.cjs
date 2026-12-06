#!/usr/bin/env node
/** 使用 electron-builder 锁定的 NSIS 缓存编译独立 Windows 更新器。 */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { getBinFromUrl } = require('app-builder-lib/out/binDownload')

const root = path.resolve(__dirname, '..')
const output = path.join(root, 'build', 'generated', 'NovelForgeUpdater.exe')

/** 独立原生窗口从浅色主题源头取色，避免复制一套会漂移的品牌色常量。 */
function readThemeColor(theme, name) {
  const match = new RegExp(`--color-${name}:\\s*#([0-9a-fA-F]{6})\\s*;`).exec(theme)
  if (!match) throw new Error(`浅色主题缺少原生更新器颜色：--color-${name}`)
  return match[1].toUpperCase()
}

async function main() {
  if (process.platform !== 'win32') return
  const [nsis, resources] = await Promise.all([
    getBinFromUrl('nsis-3.0.4.1', 'nsis-3.0.4.1.7z', 'VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q=='),
    getBinFromUrl('nsis-resources-3.4.1', 'nsis-resources-3.4.1.7z', 'Dqd6g+2buwwvoG1Vyf6BHR1b+25QMmPcwZx40atOT57gH27rkjOei1L0JTldxZu4NFoEmW4kJgZ3DlSWVON3+Q=='),
  ])
  const css = fs.readFileSync(path.join(root, 'src', 'index.css'), 'utf8')
  const themeStart = css.indexOf(':root {')
  const themeEnd = css.indexOf('.galaxy {', themeStart)
  if (themeStart < 0 || themeEnd < 0) throw new Error('浅色主题范围不存在')
  const theme = css.slice(themeStart, themeEnd)
  fs.mkdirSync(path.dirname(output), { recursive: true })
  const args = [
    '/V2', '/WX', '/INPUTCHARSET', 'UTF8', '/NOCD',
    `/DUPDATER_OUT=${output}`,
    `/DUPDATER_ICON=${path.join(root, 'build', 'icon.ico')}`,
    `/DUPDATER_ACCENT=${readThemeColor(theme, 'accent')}`,
    `/DUPDATER_TRACK=${readThemeColor(theme, 'active')}`,
    `/DUPDATER_INCLUDE_DIR=${path.join(root, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include')}`,
    `/DUPDATER_PLUGIN_DIR=${path.join(resources, 'plugins', 'x86-unicode')}`,
    path.join(root, 'build', 'updater.nsi'),
  ]
  execFileSync(path.join(nsis, 'Bin', 'makensis.exe'), args, { cwd: root, stdio: 'inherit' })
  const bytes = fs.readFileSync(output)
  if (bytes.length === 0) throw new Error('独立更新器构建为空文件')
  console.log(`[updater] ${bytes.length} bytes sha256=${createHash('sha256').update(bytes).digest('hex')}`)
}

main().catch(error => { console.error(error); process.exitCode = 1 })
