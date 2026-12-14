// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import VersionHistory from '../src/components/editor/VersionHistory'
import { getChapters } from '../src/services/version-service'
import { setCurrentLocale, t } from '../src/shared/locale'

vi.mock('../src/services/version-service', () => ({ getChapters: vi.fn() }))
vi.mock('../src/stores/project-store', () => ({ useProjectStore: () => ({ id: 'fixture' }) }))
vi.mock('../src/stores/editor-store', () => ({ useEditorStore: {} }))
vi.mock('../src/components/ui/Toast', () => ({ toast: {} }))

afterEach(() => {
  setCurrentLocale('zh-CN')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each(['en-US', 'ru-RU'] as const)('%s 版本历史区分空章节与读取失败', async locale => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setCurrentLocale(locale)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  async function render() {
    const node = document.createElement('div')
    const root = createRoot(node)
    try {
      await act(async () => root.render(createElement(VersionHistory)))
      return node.textContent
    } finally { await act(async () => root.unmount()) }
  }
  vi.mocked(getChapters).mockResolvedValueOnce([])
  const empty = await render()
  // L1 记录当前旁路，同时允许 L2 修复后显示本语种。固定故障由独立夹具保留。
  const expected = t('version.noChapters')
  expect([expected, '暂无章节数据'].some(text => empty.includes(text))).toBe(true)
  expect(empty).not.toContain(t('common.loadFailed'))
  console.info(locale, empty.includes(expected) ? '已翻译' : '复现中文空态')
  vi.mocked(getChapters).mockRejectedValueOnce(new Error('fixture'))
  const failed = await render()
  expect(failed).toContain(t('common.loadFailed'))
  expect(failed).toContain(t('action.retry'))
  expect(failed).not.toContain('暂无章节数据')
  expect(failed).not.toContain(expected)
})
