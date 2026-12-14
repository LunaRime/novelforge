import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { UI_TEXTS_DATA } from '../src/shared/locale-data'
import { localizeTemplate } from '../src/services/prompt-templates'
import { entries, inspect } from './i18n-index.mjs'

// 故障只在测试夹具中构造，不写回生产字典。L2 可以复用这些输入验证诊断。
const file = 'scripts/i18n-cases.tsx.txt'
const sample = readFileSync(file, 'utf8')
const hits = new Map<string, string>()
inspect(file.slice(0, -4), sample, (kind: string, value: string, at: () => string) => {
  hits.set(kind + ' ' + value, at())
})
const fixture = `export const texts = {
  'fixture.missingLocale': { 'zh-CN': '草稿', 'en-US': 'Draft' },
  'fixture.blank': { 'zh-CN': '草稿', 'en-US': 'Draft', 'ru-RU': '  ' },
  'fixture.count': { 'zh-CN': '共 {count} 章', 'en-US': 'Chapters', 'ru-RU': 'Глав: {count}' },
  'fixture.draft': { 'zh-CN': '草稿', 'en-US': 'Draft', 'ru-RU': 'Черновик' }
}`
const rows = entries('fixture.ts', fixture)

it('缺俄语列会被旧的真值检查发现，纯空格会漏过', () => {
  expect(rows[0].values['ru-RU']).toBeUndefined()
  expect(rows[1].values['ru-RU']).toBeTruthy()
  expect(rows[1].values['ru-RU'].trim()).toBe('')
})

it('三语均非空时仍可能丢失插值', () => {
  const values = rows[2].values
  expect(Object.values(values).every(Boolean)).toBe(true)
  expect(values['zh-CN']).toContain('{count}')
  expect(values['en-US']).not.toContain('{count}')
  expect(values['ru-RU']).toContain('{count}')
})

it('别名错键与枚举缺项均不会以直接字面量调用出现', () => {
  expect(hits.get('translate fixture.missing')).toContain(':2:')
  expect(Object.hasOwn(UI_TEXTS_DATA, 'fixture.missing')).toBe(false)
  expect(sample).toContain("['draft', 'published']")
  expect(sample).toContain('t(`fixture.${phase}`)')
  const keys = new Set(rows.map((r: { key: string }) => r.key))
  expect(['draft', 'published'].filter(phase => !keys.has('fixture.' + phase))).toEqual(['published'])
})

it('空态可复用现有键，数字框应显示实际数字，保留技术字面量', () => {
  expect(hits.get('JSX ' + UI_TEXTS_DATA['version.noChapters']['zh-CN'])).toContain(':5:')
  expect(hits.get('placeholder DEFAULT_WORDS_PER_CHAPTER')).toContain(':6:')
  expect(hits.get('title Ctrl+S')).toContain(':7:')
  expect(hits.get('placeholder https://example.org')).toContain(':7:')
  expect(hits.has('JSX manuscript')).toBe(false)
  expect(hits.has('JSX 无变化')).toBe(false)
})

it('缺少俄语内置变体时最终内容非空，但实际显示英文', () => {
  const result = localizeTemplate({ key: 'fixture', name: '', description: '', variables: { name: '人物' },
    content: '人物 {{name}}', contentLocales: { 'en-US': 'Character {{name}}' } }, 'ru-RU')
  expect(result.contentLocales?.['ru-RU']).toBeUndefined()
  expect(result.content).toBe('Character {{name}}')
})

it('保留合法字面花括号，按诊断调用的实参分别替换开闭数量', () => {
  const values = UI_TEXTS_DATA['log.render.diagBraceMismatch']
  for (const text of Object.values(values)) {
    const rendered = text.replace('{open}', '17').replace('{close}', '13')
    expect(rendered).toMatch(/\{\s*17/)
    expect(rendered).toContain('13')
    expect(rendered).toContain('}')
    expect(rendered).not.toMatch(/\{(?:open|close)\}/)
  }
})
