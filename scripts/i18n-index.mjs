import { readFileSync, readdirSync } from 'node:fs'
import ts from 'typescript'

export const languages = ['zh-CN', 'en-US', 'ru-RU']
const directory = 'src/shared/locale-data'

function parse(file, source) {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
}

function location(source, node) {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
  return source.fileName + ':' + (line + 1) + ':' + (character + 1)
}

// 只读源码，拒绝执行分片中的任意表达式。测试另与实际合并字典逐键对拍。
export function entries(file, code) {
  const source = parse(file, code)
  const rows = []
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      let obj = declaration.initializer
      while (obj && (ts.isAsExpression(obj) || ts.isSatisfiesExpression(obj))) obj = obj.expression
      if (!obj || !ts.isObjectLiteralExpression(obj)) continue
      for (const prop of obj.properties) {
        const at = location(source, prop)
        if (!ts.isPropertyAssignment(prop) || !ts.isObjectLiteralExpression(prop.initializer)) throw Error(at)
        const values = Object.create(null)
        for (const item of prop.initializer.properties) {
          if (!ts.isPropertyAssignment(item) || !ts.isStringLiteralLike(item.initializer)) throw Error(location(source, item))
          values[item.name.text] = item.initializer.text
        }
        rows.push({ key: prop.name.text, at, values, calls: [], candidates: [] })
      }
    }
  }
  return rows
}

export function dictionary() {
  const rows = []
  const shards = readdirSync(directory).filter(f => f.endsWith('.ts') && f !== 'index.ts').sort()
  for (const name of shards) {
    const file = directory + '/' + name
    rows.push(...entries(file, readFileSync(file, 'utf8')))
  }
  return rows
}

export function search(rows, query) {
  const needle = query.trim().toLowerCase()
  return rows.filter(row => [row.key, ...Object.values(row.values)].some(s => s.toLowerCase().includes(needle)))
}

// 保留语法证据类别。界面上的同文只能提示复用，不能算作已有的翻译调用。
export function inspect(file, code, visit) {
  const source = parse(file, code)
  function walk(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length
      && ts.isStringLiteralLike(node.arguments[0])) {
      visit(node.expression.text, node.arguments[0].text, () => location(source, node))
    } else if (ts.isJsxText(node) && node.text.trim()) {
      visit('JSX', node.text.trim(), () => location(source, node))
    } else if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)
      && ['title', 'placeholder', 'aria-label', 'alt'].includes(node.name.getText(source))) {
      visit(node.name.getText(source), node.initializer.text, () => location(source, node.initializer))
    }
    ts.forEachChild(node, walk)
  }
  walk(source)
}

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const file = dir + '/' + entry.name
    if (entry.isDirectory()) {
      if (file !== directory && !['node_modules', 'dist', 'stories', '__tests__'].includes(entry.name)) yield* files(file)
    } else if (entry.isFile() && /\.tsx?$/.test(file) && !/\.(test|spec|stories|d)\.tsx?$/.test(file)) yield file
  }
}

export function consumers(rows) {
  const keys = new Map(rows.map(row => [row.key, row]))
  const translations = new Map()
  for (const row of rows) {
    for (const value of new Set(Object.values(row.values))) {
      if (!translations.has(value)) translations.set(value, [])
      translations.get(value).push(row)
    }
  }
  let count = 0
  for (const dir of ['src', 'electron']) {
    for (const file of files(dir)) {
      count++
      inspect(file, readFileSync(file, 'utf8'), (kind, value, at) => {
        if (kind === 't') keys.get(value)?.calls.push(at())
        else if (['JSX', 'title', 'placeholder', 'aria-label', 'alt'].includes(kind)) {
          for (const row of translations.get(value) ?? []) row.candidates.push(kind + ' ' + at())
        }
      })
    }
  }
  return count
}
