import ts from 'typescript'
import { createHash } from 'node:crypto'
import { languages } from './i18n-index.mjs'

// 单花括号用于 UI，双花括号属于提示模板。诊断示例中的额外单边括号是文本。
export function parameters(value) {
  const names = new Set()
  for (const m of value.matchAll(/\{([a-zA-Z_]\w*)\}/g)) {
    if (value[m.index - 1] === '{' && value[m.index + m[0].length] === '}') continue
    names.add(m[1])
  }
  return [...names].sort()
}

export function rules(rows, mergedKeys) {
  const findings = []
  const seen = new Set()
  const byText = new Map()
  const keys = new Map()
  const used = new Set()
  const required = new Map()
  function add(rule, at, key, action, node, level = 'error', lang = '-') {
    const [file, line, column] = at.split(':')
    // 不依赖行序。相同节点重复出现时用序号区分，旧豁免不能抵消新副本。
    const hash = createHash('sha256').update(JSON.stringify([rule, file, key, lang, node])).digest('hex').slice(0, 24)
    let n = 1
    while (seen.has(hash + '-' + n)) n++
    const id = hash + '-' + n
    seen.add(id)
    findings.push({ id, level, rule, file, line: Number(line), column: Number(column), lang, key, action })
  }
  for (const { key, values, at } of rows) {
    if (keys.has(key)) add('duplicate', at, key, '检查同名声明 ' + keys.get(key), key)
    keys.set(key, at)
    if (!mergedKeys.has(key)) add('notExported', at, key, '在入口导入并展开分片', key)
    const expected = parameters(values['zh-CN'] ?? '').join(',')
    required.set(key, parameters(values['zh-CN'] ?? ''))
    for (const lang of languages) {
      const value = values[lang]
      if (!value?.trim()) {
        add(value == null ? 'missingLocale' : 'emptyValue', at, key, '补齐非空译文', values, 'error', lang)
        continue
      }
      if (!byText.has(value)) byText.set(value, new Set())
      byText.get(value).add(key)
      if (parameters(value).join(',') !== expected) add('parameters', at, key, '核对参数 ' + expected, values, 'error', lang)
      if (lang !== 'zh-CN' && value === values['zh-CN']) add('sameText', at, key, '确认同文或品牌', values, 'review', lang)
    }
  }

  function scan(source, checker, file) {
    function report(node, rule, key, action, level) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
      add(rule, [file, line + 1, character + 1].join(':'), key, action, node.getText(source), level)
    }
    function declaration(node) {
      const symbol = checker.getSymbolAtLocation(node)
      return symbol?.valueDeclaration ?? symbol?.declarations?.[0]
    }
    // 只跟踪没有重新赋值的局部常量。限制深度，避免循环引用或巨型联合展开。
    function unwrap(node, depth = 0) {
      if (depth > 6) return node
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return unwrap(node.expression, depth + 1)
      if (ts.isIdentifier(node)) {
        const d = declaration(node)
        if (d && ts.isVariableDeclaration(d) && d.initializer && (d.parent.flags & ts.NodeFlags.Const)) return unwrap(d.initializer, depth + 1)
      }
      return node
    }
    function finite(node) {
      // 使用调用位置经控制流收窄后的类型，不能回退到变量声明处的完整联合。
      if (ts.isAsExpression(node)) return finite(node.expression)
      if (ts.isStringLiteralLike(node)) return [node.text]
      if (ts.isTemplateExpression(node)) {
        let values = [node.head.text]
        for (const span of node.templateSpans) {
          const options = finite(span.expression)
          if (!options || options.length * values.length > 128) return
          values = values.flatMap(s => options.map(v => s + v + span.literal.text))
        }
        return values
      }
      const type = checker.getTypeAtLocation(node)
      const list = type.isUnion() ? type.types : [type]
      if (list.length <= 128 && list.every(t => t.isStringLiteral() || t.isNumberLiteral())) return list.map(t => String(t.value))
    }
    function translator(node, depth = 0) {
      if (depth > 4) return false
      if (ts.isPropertyAccessExpression(node)) return node.name.text === 't' && !!declaration(node.name)?.getSourceFile().fileName.endsWith('/locale.ts')
      if (!ts.isIdentifier(node)) return false
      const d = declaration(node)
      if (d && ts.isImportSpecifier(d)) {
        const name = (d.propertyName ?? d.name).text
        const symbol = checker.getAliasedSymbol(checker.getSymbolAtLocation(node))
        if (symbol.declarations?.some(fn => fn.parameters?.[0]?.type?.getText() === 'TextKey')) return true
        return ['t', 'formatText'].includes(name) && d.parent.parent.parent.moduleSpecifier.text.endsWith('/locale')
      }
      if (d && ts.isBindingElement(d)) return (d.propertyName ?? d.name).getText() === 't'
        && d.parent.parent.initializer?.expression?.getText() === 'useTranslation'
      if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isIdentifier(d.initializer)) return translator(d.initializer, depth + 1)
      const fn = d && ts.isVariableDeclaration(d) ? d.initializer : d
      return (!d && (node.text === 't' || node.text === 'formatText')) || fn?.parameters?.[0]?.type?.getText() === 'TextKey'
    }
    function visible(node, context, definite = true, depth = 0) {
      if (depth > 8) return
      const value = unwrap(node)
      if (ts.isBinaryExpression(value) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
        visible(value.right, context, definite, depth + 1)
        return
      }
      if (ts.isConditionalExpression(value)) {
        visible(value.whenTrue, context, definite, depth + 1)
        visible(value.whenFalse, context, definite, depth + 1)
        return
      }
      if (!ts.isJsxText(value) && !ts.isStringLiteralLike(value) && !ts.isTemplateExpression(value)) return
      const text = ts.isTemplateExpression(value) ? [value.head.text, ...value.templateSpans.map(s => s.literal.text)].join(' ') : value.text.trim()
      if (!/\p{L}/u.test(text) || /^(?:https?:\/\/|(?:Ctrl|Alt|Cmd|Shift|⌘)\+|F\d{1,2}$)/i.test(text)) return
      const reuse = [...(byText.get(text) ?? [])].join(', ')
      const technical = (text === 'text' && file.endsWith('/MarkdownContent.tsx')) || /^(?:Threadwren|NovelForge|WordPress|GitHub|JSON|URL|API|PNG|JPEG|PDF|ZIP|Markdown|Esc|Enter|Tab|Ctrl|Shift|PID|HTTP|SOCKS5|ZH|EN|RU|AI|ComfyUI|FLUX1\.1 \[pro\])$/i.test(text.trim())
        || /^(?:v|K|B|ms|s|\/s|SHA-256|\.md|\.txt|Threadwren v|\/compact --restore|text-embedding-3-small|gpt-4o|AI)$/.test(text.replace(/[ ·:$\/「」]/g, ''))
        || /^\s*(?:·\s*)?(?:SHA-256|\/compact --restore|Threadwren v)(?:\s*·)?\s*$/.test(text)
      report(node, 'visible.' + context, reuse, reuse ? '核对语境后复用已有键' : '核对显示路径并使用翻译或格式化值', definite && !technical ? 'error' : 'review')
    }
    function walk(node) {
      if (ts.isCallExpression(node) && node.arguments.length) {
        const name = node.expression.getText(source)
        const arg = node.arguments[0]
        if (translator(node.expression)) {
          const candidates = finite(arg)
          if (!candidates) report(arg, 'dynamic', '', '核对外部键或改用有限映射', 'review')
          else for (const key of candidates) {
            used.add(key)
            const args = node.arguments[1]
            if (name === 'formatText' && args && ts.isObjectLiteralExpression(args)
              && args.properties.every(p => p.name && !ts.isComputedPropertyName(p.name))) {
              const supplied = new Set(args.properties.map(p => p.name.text))
              for (const param of required.get(key) ?? []) if (!supplied.has(param)) report(args, 'missingParameter', key, '补齐参数 ' + param)
            }
            if (!keys.has(key)) report(arg, 'missingKey', key, '补齐键或修正映射')
          }
        } else if (/^(?:toast\.(?:error|success|info|warning)|(?:window\.)?(?:alert|confirm|prompt)|alertError)$/.test(name)) {
          visible(arg, 'dialog')
          if (ts.isPropertyAccessExpression(arg) && ['error', 'message'].includes(arg.name.text)) report(arg, 'externalError', '', '核对 IPC 错误到本地化消息的映射', 'review')
        } else if (name.endsWith('onProgress')) visible(arg, 'progress', false)
      } else if (ts.isJsxText(node)) visible(node, 'jsx')
      else if (ts.isJsxExpression(node) && node.expression && ts.isJsxElement(node.parent)) visible(node.expression, 'jsx')
      else if (ts.isJsxAttribute(node) && ['title', 'aria-label', 'placeholder', 'alt'].includes(node.name.getText(source))) {
        const value = node.initializer
        if (value && ts.isStringLiteral(value)) visible(value, node.name.text)
        else if (value?.expression) visible(value.expression, node.name.text)
      } else if (ts.isPropertyAssignment(node) && ['label', 'title', 'message', 'detail', 'buttons'].includes(node.name.getText(source))) {
        const owner = node.parent.parent
        if (file.startsWith('electron/') && ts.isCallExpression(owner) && /dialog\.show/.test(owner.expression.getText(source))) {
          const values = ts.isArrayLiteralExpression(node.initializer) ? node.initializer.elements : [node.initializer]
          for (const v of values) visible(v, 'electron')
        } else if (file.startsWith('electron/') && node.name.getText(source) === 'label') visible(node.initializer, 'menu', file.endsWith('/main.ts'))
      }
      if (ts.isAsExpression(node) && node.type.getText(source) === 'TextKey') report(node, 'assertion', '', '迁移到受约束的键映射', 'review')
      ts.forEachChild(node, walk)
    }
    walk(source)
  }
  return { findings, scan, used }
}
