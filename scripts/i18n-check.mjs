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
let changed = changes()
const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile)
if (config.error) throw Error('tsconfig.json')
const { options, fileNames } = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd())
const production = file => !/\.(?:test|spec|stories)\.tsx?$/.test(file) && !file.includes('/__tests__/') && !file.includes('/stories/')
const roots = fileNames.filter(production)
const dictionaryIndex = 'src/shared/locale-data/index.ts'
// 先读取模块依赖，再让 TypeScript 只为受影响的根及其依赖加载完整类型。
function affected(files) {
  const graph = new Map()
  const cache = ts.createModuleResolutionCache(process.cwd(), s => s, options)
  for (const path of roots) {
    if (path.endsWith('.d.ts')) continue
    const file = normalize(path)
    const source = readFileSync(path, 'utf8')
    for (const { fileName: name } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!name.startsWith('.') && !name.startsWith('@/')) continue
      // 无类型代码的样式和图片不会反向依赖 TSX。
      if (/\.(?:css|png)$/.test(name)) continue
      const result = ts.resolveModuleName(name, path, options, ts.sys, cache).resolvedModule
      if (!result) return
      const target = normalize(result.resolvedFileName)
      if (!graph.has(target)) graph.set(target, new Set())
      graph.get(target).add(file)
    }
  }
  for (const file of files) for (const parent of graph.get(file) ?? []) files.add(parent)
  return files
}
if (changed) changed = affected(changed)
const inputs = changed ? roots.filter(path => path.endsWith('.d.ts') || normalize(path) === dictionaryIndex || changed.has(normalize(path))) : roots
const program = ts.createProgram(inputs, options)
const checker = program.getTypeChecker()
const index = program.getSourceFile(dictionaryIndex)
const symbol = checker.getExportsOfModule(checker.getSymbolAtLocation(index)).find(s => s.name === 'UI_TEXTS_DATA')
const merged = new Set(checker.getTypeOfSymbolAtLocation(symbol, index).getProperties().map(p => p.name))
const rows = dictionary()
const { findings, scan, used } = rules(rows, merged)
const sources = program.getSourceFiles().filter(s => !s.isDeclarationFile && production(s.fileName)
  && /^(src|electron)\//.test(normalize(s.fileName)) && !normalize(s.fileName).startsWith('src/shared/locale-data/'))

let scanned = 0
for (const source of sources) {
  const file = normalize(source.fileName)
  if (changed && !changed.has(file)) continue
  scan(source, checker, file)
  scanned++
}
if (!merged.size || (!changed && (!sources.length || !used.size))) throw Error('国际化检查未读到源码或词条')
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
