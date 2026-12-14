import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { rules, parameters } from './i18n-rules.mjs'
import { entries } from './i18n-index.mjs'

const file = 'fault.tsx'
function check(code: string) {
  // 隔离编译最小样本，不在每个测试分片构建产品完整依赖图。
  const host = ts.createCompilerHost({ noLib: true })
  host.getSourceFile = name => name === file ? ts.createSourceFile(file, code + "\ndeclare global { interface ReadonlyArray<T> { readonly [n: number]: T } interface Array<T> { [n: number]: T } }", ts.ScriptTarget.Latest, true) : undefined
  const program = ts.createProgram([file], { noLib: true, noResolve: true, jsx: ts.JsxEmit.Preserve }, host)
  const data = entries('fixture.ts', `export const data = {
    'fixture.draft': { 'zh-CN': '暂无章节数据', 'en-US': 'Empty', 'ru-RU': 'Нет' },
    'fixture.count': { 'zh-CN': '共 {count}', 'en-US': 'Total', 'ru-RU': '  ' },
    'fixture.absent': { 'zh-CN': '草稿', 'en-US': 'Draft' }
  }`)
  const audit = rules([...data, data[0]], new Set(['fixture.draft', 'fixture.count']))
  audit.scan(program.getSourceFile(file), program.getTypeChecker(), file)
  return audit.findings
}

it('逐项定位词条、别名、有限模板串、属性和插值缺失', () => {
  const issues = check(readFileSync('scripts/i18n-cases.tsx.txt', 'utf8') + "\nformatText('fixture.count', {})")
  expect(issues.map((i: {rule: string}) => i.rule)).toEqual(expect.arrayContaining([
    'missingLocale', 'emptyValue', 'duplicate', 'parameters', 'notExported', 'missingParameter',
  ]))
  for (const [line, rule, key] of [
    [2, 'missingKey', 'fixture.missing'], [4, 'missingKey', 'fixture.published'],
    [5, 'visible.jsx', 'fixture.draft'], [6, 'visible.placeholder', ''],
  ]) expect(issues).toContainEqual(expect.objectContaining({ file, line, rule, key }))
  expect(issues).not.toContainEqual(expect.objectContaining({ file, line: 7 }))
})

it('合法花括号、同名普通函数及动态未知来源分开处理', () => {
  expect(parameters('{{open} 开 / {close} 闭} {{name}} {open}')).toEqual(['close', 'open'])
  const findings = check("const {t: tr} = useTranslation(); tr('fixture.absentKey'); tr(external); function t(value: string) { return value }; t('ignore')")
  expect(findings).toContainEqual(expect.objectContaining({ rule: 'missingKey', key: 'fixture.absentKey' }))
  expect(findings).toContainEqual(expect.objectContaining({ rule: 'dynamic', level: 'review' }))
  expect(findings).not.toContainEqual(expect.objectContaining({ key: 'ignore' }))
})
