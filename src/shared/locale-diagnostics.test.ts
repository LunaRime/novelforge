import { afterEach, expect, it } from 'vitest'
import { collectLocaleIssues, localeIssues } from './locale-diagnostics'
import { UI_TEXTS, formatText, setCurrentLocale, t, type TextKey } from './locale'

afterEach(() => {
  collectLocaleIssues()
  setCurrentLocale('zh-CN')
  delete UI_TEXTS['fixture.demo']
})

it('诊断按语言和位置去重，关闭清空且不改变回退契约', () => {
  const key = 'fixture.demo' as TextKey
  expect(t(key)).toBe(key)
  expect(localeIssues()).toEqual([])
  collectLocaleIssues('history')
  t(key)
  t(key)
  collectLocaleIssues('renderer')
  t(key)
  setCurrentLocale('ru-RU')
  UI_TEXTS[key] = { 'zh-CN': '回退', 'en-US': '  ' } as typeof UI_TEXTS[string]
  expect(t(key)).toBe('回退')
  setCurrentLocale('en-US')
  expect(t(key)).toBe('  ')
  formatText('version.snapshotVsCurrent', {})
  expect(localeIssues().map(i => i.kind)).toEqual(['missingKey', 'missingKey', 'fallbackLocale', 'emptyValue', 'unresolvedParameter'])
  collectLocaleIssues()
  expect(localeIssues()).toEqual([])
})

it('重复插值不会再次展开用户值，诊断有界且不记录正文', () => {
  collectLocaleIssues('history')
  const key = 'fixture.demo' as TextKey
  UI_TEXTS[key] = { 'zh-CN': '{a}/{b}/{a} {{code}}', 'en-US': '', 'ru-RU': '' }
  expect(formatText(key, { a: '$&{b}', b: 3 })).toBe('$&{b}/3/$&{b} {{code}}')
  const external = '未发布的稿件'
  t(external as TextKey)
  for (let i = 0; i < 200; i++) t(('fixture.' + i) as TextKey)
  expect(localeIssues()).toHaveLength(128)
  expect(JSON.stringify(localeIssues())).not.toContain('稿件')
})
