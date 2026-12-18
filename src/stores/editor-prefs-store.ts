import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface WritingAppearance {
  proseFontSize: number
  measureWidth: number
  prosePaper: 'theme' | 'warm'
  listDensity: 'compact' | 'standard' | 'comfortable'
}

export const DEFAULT_WRITING_APPEARANCE: WritingAppearance = {
  proseFontSize: 17,
  measureWidth: 760,
  prosePaper: 'theme',
  listDensity: 'standard',
}

/**
 * 与主题和字体分开持久化。正文排版作用于 prose 模式，密度仅作用于显式接入的列表。
 */
export interface EditorPrefsState extends WritingAppearance {
  /** 打字机滚动：光标保持垂直 40% */
  typewriter: boolean
  /** 当前段落高亮（专注模式下同时压暗其它段落） */
  paragraphFocus: boolean
  setProseFontSize: (size: number) => void
  setMeasureWidth: (width: number) => void
  toggleTypewriter: () => void
  toggleParagraphFocus: () => void
  applyWritingAppearance: (appearance: WritingAppearance) => void
}

export const FONT_MIN = 14
export const FONT_MAX = 28
export const clampProseSize = (value: number) => Number.isFinite(value)
  ? Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(value)))
  : DEFAULT_WRITING_APPEARANCE.proseFontSize

const MIN_MEASURE = 720
const MAX_MEASURE = 800
const clampMeasure = (width: number) => Number.isFinite(width)
  ? Math.min(MAX_MEASURE, Math.max(MIN_MEASURE, Math.round(width)))
  : DEFAULT_WRITING_APPEARANCE.measureWidth

export function selectWritingAppearance({ proseFontSize, measureWidth, prosePaper, listDensity }: EditorPrefsState): WritingAppearance {
  return { proseFontSize, measureWidth, prosePaper, listDensity }
}

export const useEditorPrefsStore = create<EditorPrefsState>()(persist((set, get) => ({
  ...DEFAULT_WRITING_APPEARANCE,
  typewriter: true,
  paragraphFocus: true,
  setProseFontSize: (proseFontSize) => set({ proseFontSize: clampProseSize(proseFontSize) }),
  setMeasureWidth: (measureWidth) => set({ measureWidth: clampMeasure(measureWidth) }),
  toggleTypewriter: () => set((s) => ({ typewriter: !s.typewriter })),
  toggleParagraphFocus: () => set((s) => ({ paragraphFocus: !s.paragraphFocus })),
  applyWritingAppearance: (appearance) => {
    const previous = selectWritingAppearance(get())
    try {
      set({ ...appearance, proseFontSize: clampProseSize(appearance.proseFontSize), measureWidth: clampMeasure(appearance.measureWidth) })
    } catch (error) {
      // 持久化失败时恢复界面原值，调用方负责提示。
      try { set(previous) } catch { /* 保留原始异常。 */ }
      throw error
    }
  },
}), {
  name: 'novelforge:editor-prefs',
  merge: (saved, current) => {
    const state = { ...current, ...(saved as Partial<EditorPrefsState>) }
    return { ...state, proseFontSize: clampProseSize(state.proseFontSize), measureWidth: clampMeasure(state.measureWidth) }
  },
}))

if (typeof document !== 'undefined') {
  const applyAppearanceToDocument = ({ prosePaper, listDensity }: WritingAppearance) => {
    document.documentElement.dataset.v3ProsePaper = prosePaper
    document.documentElement.dataset.v3ListDensity = listDensity
  }
  applyAppearanceToDocument(useEditorPrefsStore.getState())
  useEditorPrefsStore.subscribe((next, previous) => {
    if (next.prosePaper !== previous.prosePaper || next.listDensity !== previous.listDensity) applyAppearanceToDocument(next)
  })
}
