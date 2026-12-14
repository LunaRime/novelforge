import type { SupportedLocale } from './locale'

type Kind = 'missingKey' | 'fallbackLocale' | 'emptyValue' | 'unresolvedParameter'
type Scope = 'renderer' | 'main' | 'history' | 'config:set-locale' | 'workflow'
type Finding = { kind: Kind; locale: SupportedLocale; key: string; scope: Scope }

// 仅开发和测试构建允许显式开启。诊断记录不保留插值、正文或错误原文。
declare const __I18N_DEV__: boolean
const available = typeof __I18N_DEV__ !== 'undefined' && __I18N_DEV__
let scope: Scope | undefined
const findings = new Map<string, Finding>()

export function collectLocaleIssues(source?: Scope) {
  if (!available) return
  scope = source
  if (!source) findings.clear()
}

export function localeIssues() {
  return Array.from(findings.values(), item => ({ ...item }))
}

export function diagnose(kind: Kind, locale: SupportedLocale, key: string) {
  if (!available || !scope || findings.size >= 128) return
  // 未知键可能来自外部，只有符合分段键格式的标识可进入记录。
  const id = /^[a-zA-Z][\w-]{0,39}(?:\.[\w-]{1,40}){1,5}$/.test(key) ? key : '?'
  findings.set([kind, locale, scope, id].join('/'), { kind, locale, key: id, scope })
}
