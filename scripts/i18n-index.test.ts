import { expect, it } from 'vitest'
import { UI_TEXTS_DATA } from '../src/shared/locale-data'
import { dictionary, inspect, search } from './i18n-index.mjs'

const rows = dictionary()

it('分片声明与实际入口逐键、逐语言一致，不允许同名覆盖', () => {
  const indexed = new Map(rows.map((row: { key: string; values: object }) => [row.key, row.values]))
  expect(indexed.size).toBe(rows.length)
  expect(Object.fromEntries(indexed)).toEqual(UI_TEXTS_DATA)
})

it('按完整键、前缀和三语文案检索，不将同文合并', () => {
  for (const term of ['version.', 'version.noChapters', '暂无章节数据', 'NO CHAPTER DATA', 'нет данных о главах']) {
    expect(search(rows, term)).toContainEqual(expect.objectContaining({ key: 'version.noChapters' }))
  }
  expect(search(rows, '保存').length).toBeGreaterThan(1)
  expect(search(rows, 'missing.example.noKey')).toEqual([])
})

it('忽略注释、字符串中的伪调用和动态键，区分同文与直接引用', () => {
  const hits: string[] = []
  inspect('panel.tsx', [
    "// t('comment')", "const example = \"t('string')\"",
    "t('version.noChapters')", 't(key)', '<p title="标题">暂无章节数据</p>',
  ].join(';\n'), (kind: string, text: string, at: () => string) => hits.push([kind, text, at()].join(' ')))
  expect(hits).toEqual(['t version.noChapters panel.tsx:3:1', 'title 标题 panel.tsx:5:10', 'JSX 暂无章节数据 panel.tsx:5:15'])
})
