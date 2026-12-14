/**
 * 国际化可扩展层 — Locale 配置与格式化工具
 *
 * 支持 zh-CN / en-US / ru-RU 三语动态切换。
 * 语言偏好保存在 localStorage 中，运行时通过 setCurrentLocale() 切换。
 *
 * UI 翻译字典见 locale-data/index.ts — 通过 UI_TEXTS 对象统一导出。
 */

import { diagnose } from './locale-diagnostics'
import { UI_TEXTS_DATA } from './locale-data'

// ===== locale 持久化 =====

const LOCALE_STORAGE_KEY = 'novelforge-locale'

function loadLocalePref(): string | null {
  try { return localStorage.getItem(LOCALE_STORAGE_KEY) }
  catch { return null }
}

function saveLocalePref(locale: string): void {
  try { localStorage.setItem(LOCALE_STORAGE_KEY, locale) }
  catch { /* localStorage 不可用时静默忽略 */ }
}

// ===== 语言配置 =====

/** 备选 locale 列表（UI 可切换的目标语言） */
export const SUPPORTED_LOCALES = ['zh-CN', 'en-US', 'ru-RU'] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

/** locale 友好标签（用于语言选择下拉） */
export const LOCALE_LABELS: Record<SupportedLocale, string> = {
  'zh-CN': '中文',
  'en-US': 'English',
  'ru-RU': 'Русский',
}

/** 默认 locale（注意：已废弃，请用 getCurrentLocale()） */
export const DEFAULT_LOCALE: SupportedLocale = 'zh-CN'

let currentLocale: SupportedLocale = (loadLocalePref() as SupportedLocale) || DEFAULT_LOCALE

/** 获取当前运行时 locale */
export function getCurrentLocale(): SupportedLocale {
  return currentLocale
}

/** 切换 locale 并持久化 */
export function setCurrentLocale(locale: SupportedLocale): void {
  if (SUPPORTED_LOCALES.includes(locale)) {
    currentLocale = locale
    saveLocalePref(locale)
  }
}

// ===== 格式化工具 =====

/**
 * 安全解析时间戳：无效值（旧版字符串格式如 "1781397664000.0" / 越界）
 * 返回 null，防止 Chromium 对 Invalid Date 调用 toLocale* 抛 RangeError
 */
function safeParseDate(timestamp: number | string | Date): Date | null {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 日期格式化（仅日期，无时间）；无效时间戳返回空字符串 */
export function formatLocaleDate(
  timestamp: number | string | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = safeParseDate(timestamp)
  if (!date) return ''
  return date.toLocaleDateString(currentLocale, options)
}

/** 时间格式化（仅时间）；无效时间戳返回空字符串 */
export function formatLocaleTime(
  timestamp: number | string | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = safeParseDate(timestamp)
  if (!date) return ''
  return date.toLocaleTimeString(currentLocale, options)
}

/** 日期+时间格式化；无效时间戳返回空字符串 */
export function formatLocaleDateTime(
  timestamp: number | string | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = safeParseDate(timestamp)
  if (!date) return ''
  return date.toLocaleString(currentLocale, options)
}

/** 中文友好的字符串比较（用于文件/目录排序） */
export function compareLocaleStrings(
  a: string,
  b: string,
  options?: { numeric?: boolean },
): number {
  return a.localeCompare(b, currentLocale, options)
}

// ===== UI 翻译字典 =====

/** 翻译记录类型 — 每个键必须覆盖所有 SupportedLocale */
type Texts = Record<string, Record<SupportedLocale, string>>

/** 通用 UI 文案字典 */
export const UI_TEXTS: Texts = UI_TEXTS_DATA as Texts

export type TextKey = keyof typeof UI_TEXTS_DATA

/** 获取当前 locale 下的翻译文本 */
export function t(key: TextKey): string {
  const entry = (UI_TEXTS as Record<string, Record<SupportedLocale, string>>)[key]
  if (!entry) {
    diagnose('missingKey', currentLocale, key)
    return key
  }
  const value = entry[currentLocale]
  if (value == null) diagnose('fallbackLocale', currentLocale, key)
  else if (!value.trim()) diagnose('emptyValue', currentLocale, key)
  return value ?? entry['zh-CN']
}

/** 一次替换原模板，允许参数重排和重复；参数中的美元符号与花括号保持原样。 */
export function formatText(key: TextKey, params: Readonly<Record<string, string | number>>): string {
  return t(key).replace(/\{([a-zA-Z_]\w*)\}/g, (token, name: string, offset: number, source: string) => {
    if (source[offset - 1] === '{' && source[offset + token.length] === '}') return token
    if (Object.hasOwn(params, name)) return String(params[name])
    diagnose('unresolvedParameter', currentLocale, key)
    return token
  })
}

/**
 * 某文案键的**全部语言变体**——供「跨语言解析锚点」匹配（唯一真源，勿在调用处另写副本）。
 *
 * 为什么需要：存档里的文本（压缩摘要 / 副作用回执）是用**写入时 locale** 生成的，
 * 读取端若只拿当前 locale 的 `t(key)` 去 indexOf/startsWith，用户切语言后匹配即失败
 * （回执不再独立成段、摘要分节裁剪回落保头截断）——静默退化、不报错，故必须按全语变体匹配。
 */
export function localeVariants(key: TextKey): string[] {
  const entry = (UI_TEXTS as Record<string, Record<SupportedLocale, string>>)[key]
  return entry ? Object.values(entry) : []
}
