import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import ts from 'typescript'
import { dictionary } from './i18n-index.mjs'
import { rules } from './i18n-rules.mjs'

const start = performance.now()
const flags = new Set(process.argv.slice(2))
const baselinePath = 'scripts/i18n-baseline.json'
const normalize = file => relative(process.cwd(), file).replaceAll('\\', '/')
function changes() {
  if (!flags.has('--changed')) return
  const base = process.env.I18N_BASE_SHA || 'HEAD'
  if (base !== 'HEAD' && !/^[0-9a-f]{40}$/.test(base)) return
  try {
    const git = args => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)
    const files = new Set([...git(['diff', '--name-only', '-z', base, '--']), ...git(['ls-files', '-z', '--others', '--exclude-standard'])])
    // 字典、配置、规则和动态键域变更需要重新分析全部消费者。
    if ([...files].some(f => !f.endsWith('.tsx') || !f.startsWith('src/components/'))) return
    return files
  } catch { return }
}
const changed = changes()
const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile)
if (config.error) throw Error('tsconfig.json')
const { options, fileNames } = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd())
const production = file => !/\.(?:test|spec|stories)\.tsx?$/.test(file) && !file.includes('/__tests__/') && !file.includes('/stories/')
const program = ts.createProgram(fileNames.filter(production), options)
const checker = program.getTypeChecker()
const index = program.getSourceFile('src/shared/locale-data/index.ts')
const symbol = checker.getExportsOfModule(checker.getSymbolAtLocation(index)).find(s => s.name === 'UI_TEXTS_DATA')
const merged = new Set(checker.getTypeOfSymbolAtLocation(symbol, index).getProperties().map(p => p.name))
const rows = dictionary()
const { findings, scan, used } = rules(rows, merged)
const sources = program.getSourceFiles().filter(s => !s.isDeclarationFile && production(s.fileName)
  && /^(src|electron)\//.test(normalize(s.fileName)) && !normalize(s.fileName).startsWith('src/shared/locale-data/'))

// 以实际导入符号建立反向依赖，包含重新导出。缺失模块由类型检查阻断。
if (changed) {
  const dependents = new Map()
  for (const source of sources) {
    for (const statement of source.statements) {
      if (!statement.moduleSpecifier) continue
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier)?.declarations?.[0]
      if (!target) continue
      const path = normalize(target.getSourceFile().fileName)
      if (!dependents.has(path)) dependents.set(path, new Set())
      dependents.get(path).add(normalize(source.fileName))
    }
  }
  for (const file of changed) for (const parent of dependents.get(file) ?? []) changed.add(parent)
}
let scanned = 0
for (const source of sources) {
  const file = normalize(source.fileName)
  if (changed && !changed.has(file)) continue
  scan(source, checker, file)
  scanned++
}
if (!merged.size || !sources.length || (!changed && !used.size)) throw Error('国际化检查未读到源码或词条')
const baseline = new Set(JSON.parse(readFileSync(baselinePath, 'utf8')))
for (const issue of findings) {
  if (issue.level === 'error' && baseline.has(issue.id)) issue.level = 'legacy'
}
const errors = findings.filter(i => i.level === 'error')
const result = { mode: changed ? 'changed' : 'full', scanned, keys: merged.size, errors: errors.length,
  legacy: findings.filter(i => i.level === 'legacy').length, review: findings.filter(i => i.level === 'review').length,
  ms: Math.round(performance.now() - start) }
if (flags.has('--json')) {
  const unconfirmed = changed ? undefined : rows.filter(r => !used.has(r.key)).map(r => ({ key: r.key, at: r.at }))
  console.log(JSON.stringify({ result, findings, unconfirmed }, null, 2))
} else {
  console.log(result)
  for (const i of errors) console.log(i.file + ':' + i.line + ':' + i.column, i.rule, i.lang, i.key, i.action)
}
if (errors.length) process.exitCode = 1
