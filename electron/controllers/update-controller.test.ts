/**
 * update-controller 版本比较测试（2026-10-14）
 *
 * compareSemver 是「是否有更新」的判定核心，钉死 SemVer + prerelease 比较规则。
 * ⚠️ CI 无 electron 二进制（AGENTS.md），import electron 的模块必须 vi.mock('electron')。
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.7-beta.2', getName: () => 'NovelForge', getPath: () => '' },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: () => {} },
}))

import { compareSemver, findUpdate, parseSemver } from './update-controller'

function release(version: string, prerelease: boolean, validAsset = true) {
  const name = `NovelForge-${version}-Installer.exe`
  return {
    tag_name: `v${version}`, prerelease, draft: false, published_at: '', body: null,
    assets: validAsset ? [{ name, size: 10, digest: `sha256:${'a'.repeat(64)}`,
      browser_download_url: `https://github.com/LunaRime/novelforge/releases/download/v${version}/${name}` }] : [],
  }
}

describe('渠道选择', () => {
  const releases = [release('0.1.8-beta.2', true), release('0.1.8', false), release('0.1.9-beta.1', true)]

  it('正式版只接受正式发布', () => {
    expect(findUpdate('0.1.7', releases, 'stable')?.release.tag_name).toBe('v0.1.8')
  })

  it('公测版可升级到更高 beta，也可在同 base 选择正式版', () => {
    expect(findUpdate('0.1.7-beta.3', releases, 'beta')?.release.tag_name).toBe('v0.1.9-beta.1')
    expect(findUpdate('0.1.8-beta.2', releases.slice(0, 2), 'beta')?.release.tag_name).toBe('v0.1.8')
  })

  it('最高 release 缺少受信安装包时回退较低有效版本', () => {
    expect(findUpdate('0.1.7', [release('0.1.9', false, false), release('0.1.8', false)], 'stable')
      ?.release.tag_name).toBe('v0.1.8')
  })
})

describe('compareSemver', () => {
  it('正式版大于其 prerelease', () => {
    expect(compareSemver('0.1.7', '0.1.7-beta.2')).toBeGreaterThan(0)
    expect(compareSemver('0.1.7-beta.2', '0.1.7')).toBeLessThan(0)
  })

  it('同 base 下 beta.N 递增', () => {
    expect(compareSemver('0.1.7-beta.3', '0.1.7-beta.2')).toBeGreaterThan(0)
    expect(compareSemver('0.1.7-beta.10', '0.1.7-beta.9')).toBeGreaterThan(0)
  })

  it('patch/minor 递增', () => {
    expect(compareSemver('0.1.8', '0.1.7')).toBeGreaterThan(0)
    expect(compareSemver('0.2.0', '0.1.9')).toBeGreaterThan(0)
  })

  it('相等返回 0', () => {
    expect(compareSemver('0.1.7-beta.2', '0.1.7-beta.2')).toBe(0)
    expect(compareSemver('0.1.7', '0.1.7')).toBe(0)
  })

  it('高 base 的 beta 大于低 base 的正式版', () => {
    expect(compareSemver('0.1.8-beta.1', '0.1.7')).toBeGreaterThan(0)
  })
})

describe('parseSemver', () => {
  it('解析带 prerelease 的版本', () => {
    expect(parseSemver('0.1.7-beta.2')).toEqual({ main: [0, 1, 7], pre: ['beta', 2] })
  })

  it('解析正式版（无 prerelease）', () => {
    expect(parseSemver('0.1.7')).toEqual({ main: [0, 1, 7], pre: [] })
  })

  it('畸形版本返回 null', () => {
    expect(parseSemver('v0.1.7')).toBeNull()
    expect(parseSemver('abc')).toBeNull()
  })
})
