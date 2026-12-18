import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { ipc } from '../services/ipc-client'
import { tokens } from '../tokens'

export type Theme = 'light' | 'galaxy' | 'paper' | 'dark' | 'custom'
export type CustomThemeColors = { base: 'light' | 'dark'; accent: string; paper: string }
export const CUSTOM_THEME_DEFAULTS: Record<CustomThemeColors['base'], CustomThemeColors> = {
  light: { base: 'light', accent: tokens.light.color.accent, paper: tokens.light.color.editorBg },
  dark: { base: 'dark', accent: tokens.dark.color.accent, paper: tokens.dark.color.editorBg },
}

const HEX_COLOR = /^#[\da-f]{6}$/i

/** 用基底墨色修正对比度，同时保留用户选择的原始色值。 */
export function customThemePalette(input: CustomThemeColors) {
  const base = input.base === 'dark' ? 'dark' : 'light'
  const defaults = CUSTOM_THEME_DEFAULTS[base]
  const rawPaper = HEX_COLOR.test(input.paper) ? input.paper : defaults.paper
  const rawAccent = HEX_COLOR.test(input.accent) ? input.accent : defaults.accent
  const ink = tokens[base].color.text
  const readChannels = (hex: string) => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16))
  const luminance = (hex: string) => readChannels(hex).map(channel => channel / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((total, value, i) => total + value * [0.2126, 0.7152, 0.0722][i], 0)
  const contrast = (first: string, second: string) => {
    const a = luminance(first) + 0.05
    const b = luminance(second) + 0.05
    return Math.max(a, b) / Math.min(a, b)
  }
  const mix = (first: string, second: string, ratio: number) => {
    const channels = readChannels(second)
    return '#' + readChannels(first).map((channel, i) => Math.round(channel + (channels[i] - channel) * ratio).toString(16).padStart(2, '0')).join('')
  }
  const fit = (raw: string, toward: string, accept: (candidate: string) => boolean) => {
    for (let weight = 0; weight < 1; weight += 0.025) {
      const candidate = mix(raw, toward, weight)
      if (accept(candidate)) return candidate
    }
    return toward
  }
  const paper = fit(rawPaper, defaults.paper, value => contrast(ink, value) >= 7)
  const canvas = mix(paper, ink, 0.045)
  const panel = mix(paper, ink, 0.075)
  const accent = fit(rawAccent, ink, value => contrast(value, panel) >= 4.5 && contrast(value, paper) >= 4.5)
  return { paper, canvas, panel, ink, accent, accentRgb: readChannels(accent).join(', '), primaryInk: paper }
}

// ─── 共享字体库 ─────────────────────────────────────────────────────────────

/** 内置字体 ID（界面字体和写作字体共享同一张清单） */
export type FontId = 'inter' | 'noto-sans-sc' | 'lxgw-wenkai' | 'noto-serif-sc' | 'system'

export interface FontOption {
  id: FontId
  label: string
  labelEn: string
  desc: string
  /** i18n key（有则显示时用 t() 取当前语言，label/desc 作为 fallback） */
  labelKey?: string
  descKey?: string
  /** 实际 CSS font-family 字符串 */
  family: string
  /** 预览文字（用该字体渲染，展示中英文效果） */
  preview: string
  /** @font-face src 定义数组，仅非 system 字体需要；system 字体留空 */
  fontFaces?: Array<{
    src: string
    fontWeight: string
    fontStyle?: string
  }>
}

/** 所有内置字体（界面 + 写作共用） */
export const FONT_OPTIONS: FontOption[] = [
  {
    id: 'inter',
    label: 'Inter',
    labelEn: 'Inter',
    desc: '精心设计的现代 UI 字体，英文排版优秀，界面首选',
    labelKey: undefined,
    descKey: 'font.interDesc',
    family: "'Inter', system-ui, sans-serif",
    preview: 'Aa Bb 文字 123',
    // Inter 在 index.css 中静态声明（UI 全局字体），无需动态注入
  },
  {
    id: 'noto-sans-sc',
    label: '思源黑体',
    labelEn: 'Noto Sans SC',
    desc: '黑体风格，中英文兼顾，简洁现代，科幻都市题材适用',
    labelKey: 'font.notoSans',
    descKey: 'font.notoSansDesc',
    family: "'Noto Sans SC', sans-serif",
    preview: '思源黑体 Sans',
    fontFaces: [{
      src: "url('/fonts/NotoSansSC-VariableFont_wght.ttf') format('truetype')",
      fontWeight: '100 900',
    }],
  },
  {
    id: 'lxgw-wenkai',
    label: '霞鹜文楷',
    labelEn: 'LXGW WenKai',
    desc: '楷体风格，温润典雅，最适合中文小说写作',
    labelKey: 'font.lxgw',
    descKey: 'font.lxgwDesc',
    family: "'LXGW WenKai', serif",
    preview: '春花秋月何时了',
    fontFaces: [
      { src: "url('/fonts/LXGWWenKai-Regular.ttf') format('truetype')", fontWeight: '400' },
      { src: "url('/fonts/LXGWWenKai-Medium.ttf') format('truetype')", fontWeight: '500' },
    ],
  },
  {
    id: 'noto-serif-sc',
    label: '思源宋体',
    labelEn: 'Noto Serif SC',
    desc: '宋体风格，字形端正，印刷质感强，正式文稿首选',
    labelKey: 'font.notoSerif',
    descKey: 'font.notoSerifDesc',
    family: "'Noto Serif SC', serif",
    preview: '往事如云烟，归零',
    fontFaces: [{
      src: "url('/fonts/NotoSerifSC-VariableFont_wght.ttf') format('truetype')",
      fontWeight: '100 900',
    }],
  },
  {
    id: 'system',
    label: '系统默认',
    labelEn: 'System UI',
    desc: 'macOS 使用苹方/SF Pro，原生手感，无需字体文件',
    labelKey: 'font.system',
    descKey: 'font.systemDesc',
    family: 'system-ui, -apple-system, sans-serif',
    preview: 'Aa Bb 苹方 123',
  },
]

// ─── 向后兼容：旧版 WRITING_FONT_OPTIONS 别名 ──────────────────────────────
/** @deprecated 请使用 FONT_OPTIONS */
export const WRITING_FONT_OPTIONS = FONT_OPTIONS
/** @deprecated 请使用 FontId */
export type WritingFont = FontId

// ─── 缩放常量 ─────────────────────────────────────────────────────────────

export const ZOOM_STEP = 0.05
export const ZOOM_MIN = 0.7
export const ZOOM_MAX = 1.5
export const clampZoom = (value: number) => Number.isFinite(value)
  ? +Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, value)).toFixed(2)
  : 1

/** 基准 font-size（未缩放时 html 的字号，px） */
const BASE_FONT_SIZE = 14 as const

// ─── Store 类型 ──────────────────────────────────────────────────────────

interface ThemeState {
  /** 用户选择的主题 */
  theme: Theme
  /** 实际应用的主题（解析 system 后） */
  resolvedTheme: Theme
  customColors: CustomThemeColors
  setCustomColors: (colors: CustomThemeColors) => void
  /** 当前缩放级别（1.0 = 100%） */
  zoom: number
  /** 当前写作字体（正文编辑区 → --font-writing） */
  writingFont: FontId
  /** 当前界面字体（UI 全局 → --font-sans） */
  uiFont: FontId
  /** 设置主题 */
  setTheme: (theme: Theme) => void
  /** 初始化主题监听 */
  initTheme: () => void
  /** 放大 */
  zoomIn: () => void
  /** 缩小 */
  zoomOut: () => void
  /** 重置缩放到 100% */
  zoomReset: () => void
  /** 直接设置缩放级别 */
  setZoom: (zoom: number) => void
  /** 设置写作字体 */
  setWritingFont: (font: FontId) => void
  /** 设置界面字体 */
  setUiFont: (font: FontId) => void
}

// ─── Store ───────────────────────────────────────────────────────────────

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      theme: 'light',
      resolvedTheme: 'light',
      customColors: CUSTOM_THEME_DEFAULTS.light,
      setCustomColors: colors => {
        set({ customColors: colors })
        if (get().resolvedTheme === 'custom') applyTheme('custom', colors)
      },
      zoom: 1.0,
      writingFont: 'lxgw-wenkai',
      uiFont: 'inter',

      setTheme: (theme: Theme) => {
        const resolved = resolveTheme(theme)
        // 新选择的深色主题无需再执行旧版深蓝主题迁移。
        if (theme === 'dark') localStorage.setItem('vela-theme-migrated', '1')
        set({ theme, resolvedTheme: resolved })
        applyTheme(resolved, get().customColors)
      },

      initTheme: () => {
        const { zoom, writingFont, uiFont } = get()
        let { theme } = get()

        // --- 迁移并兼容历史数据版本 ---
        // 兼容旧版系统设定的 localStorage
        if ((theme as string) === 'system') {
          theme = resolveTheme(theme)
          set({ theme })
        }
        // 如果读到旧版的 'night'，迁移为真的 'dark'
        if ((theme as string) === 'night') {
          theme = 'dark'
          set({ theme })
        }
        // 由于这里我们需要将以前的暗色变为 galaxy，如果用户之前就在用旧版 dark（此时不具备 night 属性），我们在上一个版本已经加过了 night。
        // 为了安全起见这里不再强转 dark -> galaxy，如果是直接跳版的用户，就把旧版的 dark 继承成新的黑夜 dark 也合情合理。
        // 但根据需求：“原本的深蓝色改叫 galaxy”，如果用户之前存的是旧版 'dark' (深蓝)，最好迁移。
        // 如何判断？如果 localStorage 中没有存到某处特征，我们可以直接迁移：
        if ((theme as string) === 'dark' && localStorage.getItem('vela-theme-migrated') !== '1') {
          theme = 'galaxy'
          set({ theme })
          localStorage.setItem('vela-theme-migrated', '1')
        }

        const resolved = resolveTheme(theme)
        set({ resolvedTheme: resolved })
        applyTheme(resolved, get().customColors)
        applyZoom(zoom)
        applyWritingFont(writingFont)
        applyUiFont(uiFont)
      },

      zoomIn: () => get().setZoom(get().zoom + ZOOM_STEP),
      zoomOut: () => get().setZoom(get().zoom - ZOOM_STEP),
      zoomReset: () => get().setZoom(1),
      setZoom: zoom => {
        const clamped = clampZoom(zoom)
        set({ zoom: clamped })
        applyZoom(clamped)
      },

      setWritingFont: (font: FontId) => {
        set({ writingFont: font })
        applyWritingFont(font)
      },

      setUiFont: (font: FontId) => {
        set({ uiFont: font })
        applyUiFont(font)
      },
    }),
    {
      name: 'vela-theme',
      // 旧版 Electron 用对数级别保存缩放，优先使用新版比例。
      merge: (saved, current) => {
        const state = saved as Partial<ThemeState> | undefined
        const legacy = state?.zoom == null ? Number(localStorage.getItem('vela-zoom-level')) : 0
        return { ...current, ...state, zoom: clampZoom(state?.zoom ?? 1.2 ** legacy) }
      },
      partialize: (state) => ({
        theme: state.theme,
        customColors: state.customColors,
        zoom: state.zoom,
        writingFont: state.writingFont,
        uiFont: state.uiFont,
      }),
    }
  )
)

// ─── 内部工具函数 ─────────────────────────────────────────────────────────

/** 解析主题：直接返回实际值，保留对 localStorage 旧版 system 设定的向下兼容 */
function resolveTheme(theme: Theme): Theme {
  if ((theme as string) === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return theme
}

/** 应用主题到 DOM — 支持互斥的主题 */
function applyTheme(theme: Theme, custom: CustomThemeColors) {
  const root = document.documentElement
  root.classList.remove('galaxy', 'paper', 'dark', 'nf-custom-theme')
  const tokens = ['paper', 'canvas', 'panel', 'ink', 'accent', 'accent-rgb', 'primary-ink']
  for (const token of tokens) root.style.removeProperty('--nf-custom-' + token)
  if (theme === 'custom') {
    const { paper, canvas, panel, ink, accent, accentRgb, primaryInk } = customThemePalette(custom)
    const values = [paper, canvas, panel, ink, accent, accentRgb, primaryInk]
    tokens.forEach((token, index) => root.style.setProperty('--nf-custom-' + token, values[index]))
    root.classList.toggle('dark', custom.base === 'dark')
    root.classList.add('nf-custom-theme')
  }
  if (theme === 'galaxy') {
    root.classList.add('galaxy')
  } else if (theme === 'paper') {
    root.classList.add('paper')
  } else if (theme === 'dark') {
    root.classList.add('dark')
  }
  // 窗口 chrome 不属于 DOM，得单独同步（见下）
  syncTitlebarOverlay()
}

/**
 * 让**窗口控件覆盖层**（Windows 标题栏那一条、最小化/最大化/关闭所在区域）跟随主题。
 *
 * 它由系统绘制、**不在 DOM 里**，所以 `--color-*` 管不到它 —— 用户实测「最上面那一条
 * 主题切换时没变」即此。修法是主题一变就用解析后的颜色调 `setTitleBarOverlay`。
 *
 * ⚠️ 颜色在这里算好再推给主进程，**主进程不复制调色板** —— 否则主题令牌有两份定义必然漂移。
 * 取 `getComputedStyle` 的**已解析值**（class 刚改过，这次访问会强制重算样式）。
 */
function syncTitlebarOverlay() {
  if (!ipc.isElectron) return
  const cs = getComputedStyle(document.documentElement)
  const color = cs.getPropertyValue('--color-canvas').trim()
  const symbolColor = cs.getPropertyValue('--color-text').trim()
  if (!color || !symbolColor) return
  // 非 Windows / 未启用覆盖层时主进程会吞掉该调用（只记一条 warn），这里不必处理失败
  void ipc.invoke('window:set-titlebar-overlay', { color, symbolColor }).catch(() => {})
}

/**
 * 将缩放比例应用到整个窗口。
 * Electron 环境使用 native zoomFactor；否则降级到 html root font-size。
 */
function applyZoom(zoom: number) {
  if (ipc.isElectron) {
    ipc.setZoomFactor(zoom)
  } else {
    document.documentElement.style.fontSize = `${(BASE_FONT_SIZE * zoom).toFixed(2)}px`
  }
}

/** 将写作字体应用到 --font-writing，正文编辑器通过 CSS 变量引用 */
function applyWritingFont(font: FontId) {
  const opt = FONT_OPTIONS.find((o) => o.id === font)
  if (opt) {
    document.documentElement.style.setProperty('--font-writing', opt.family)
    injectFontFace(opt)
  }
}

/** 将界面字体应用到 --font-sans，body/html 通过 font-family: var(--font-sans) 引用 */
function applyUiFont(font: FontId) {
  const opt = FONT_OPTIONS.find((o) => o.id === font)
  if (opt) {
    document.documentElement.style.setProperty('--font-sans', opt.family)
    injectFontFace(opt)
  }
}

// 跟踪已注入的字体，避免重复注入
const injectedFonts = new Set<string>()

/** 动态注入 @font-face，仅在字体首次使用时下载 */
function injectFontFace(opt: FontOption) {
  if (!opt.fontFaces || opt.fontFaces.length === 0) return
  if (injectedFonts.has(opt.id)) return
  injectedFonts.add(opt.id)

  const style = document.createElement('style')
  style.id = `font-${opt.id}`
  // @font-face 注入到 body 确保优先级正确
  for (const face of opt.fontFaces) {
    const css = `@font-face {
  font-family: '${opt.family.split("'")[1] || opt.family.split(',')[0].trim()}';
  src: ${face.src};
  font-weight: ${face.fontWeight};
  font-style: ${face.fontStyle || 'normal'};
  font-display: swap;
}`
    style.appendChild(document.createTextNode(css))
  }
  document.head.appendChild(style)

  // 后台预加载字体文件
  if (document.fonts) {
    document.fonts.load(`1em ${opt.family}`).catch(() => { /* ignore */ })
  }
}
