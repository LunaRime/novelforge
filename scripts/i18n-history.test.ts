// @vitest-environment jsdom
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import VersionHistory from '../src/components/editor/VersionHistory'
import { getChapters } from '../src/services/version-service'
import { switchLocale } from '../src/hooks/useTranslation'
import { UI_TEXTS, setCurrentLocale, t } from '../src/shared/locale'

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
  const expected = t('version.noChapters')
  expect(empty).toContain(expected)
  expect(empty).not.toContain('暂无章节数据')
  expect(empty).not.toContain(t('common.loadFailed'))
  vi.mocked(getChapters).mockRejectedValueOnce(new Error('fixture'))
  const failed = await render()
  expect(failed).toContain(t('common.loadFailed'))
  expect(failed).toContain(t('action.retry'))
  expect(failed).not.toContain('暂无章节数据')
  expect(failed).not.toContain(expected)
})

it('加载中切换语言后按最新语言展示长文本，重试不重复发起读取', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const read = vi.mocked(getChapters).mockReset()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof getChapters>>>()
  read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([])
  const node = document.createElement('div')
  const root = createRoot(node)
  const commits: string[] = []
  // 仅修改当前测试进程的界面字典，保留正文、快捷键和协议文本。
  const labels = ['status.loading', 'action.retry', 'common.loadFailed', 'version.noChapters', 'version.snapshot'] as const
  const original = labels.map(key => UI_TEXTS[key]['ru-RU'])
  try {
    labels.forEach((key, i) => { UI_TEXTS[key]['ru-RU'] = '⟦' + original[i].repeat(3) + '⟧' })
    await act(async () => root.render(createElement(Profiler, { id: 'history', onRender: (_, phase) => commits.push(phase) }, createElement(VersionHistory))))
    expect(node.textContent).toContain(t('status.loading'))
    await act(async () => switchLocale('ru-RU'))
    expect(node.textContent).toContain(t('status.loading'))
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => pending.reject(new Error('fixture')))
    expect(node.textContent).toContain(t('common.loadFailed'))
    const retry = [...node.querySelectorAll('button')].find(b => b.textContent === t('action.retry'))
    expect(retry?.textContent).toMatch(/^⟦.+⟧$/)
    await act(async () => retry!.click())
    expect(node.textContent).toContain(t('version.noChapters'))
    expect(node.querySelector('button[title]')?.title).toBe(t('version.snapshot'))
    await act(async () => switchLocale('en-US'))
    expect(node.textContent).toContain(t('version.noChapters'))
    expect(node.textContent).not.toContain('⟦')
    expect(read).toHaveBeenCalledTimes(2)
    expect(commits.filter(phase => phase === 'mount')).toHaveLength(1)
    console.info('VersionHistory', commits)
  } finally {
    await act(async () => root.unmount())
    labels.forEach((key, i) => { UI_TEXTS[key]['ru-RU'] = original[i] })
  }
})
