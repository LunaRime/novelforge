import { canonicalDocumentLocator } from '../shared/document-locator'
import { create } from 'zustand'
import { aggregateDecision } from '../services/diff/hunk-model'
import type { DiffSession } from '../services/diff/hunk-model'

import type { EditorTab } from '../shared/editor-tab'
export type { EditorTab } from '../shared/editor-tab'

interface EditorState {
  /** 打开的 Tab 列表 */
  tabs: EditorTab[]
  /** 当前活跃的 Tab ID */
  activeTabId: string | null
  /** 当前激活章节的实时字数（由 ProseEditorWrapper 上抛，供状态栏显示；0 = 无章节激活） */
  activeCharCount: number

  // ===== Actions =====
  /** 打开文件（如果已打开则激活） */
  openFile: (tab: EditorTab) => void
  /** 关闭 Tab */
  closeTab: (tabId: string) => void
  /** 激活 Tab */
  setActiveTab: (tabId: string) => void
  /** 更新当前激活章节字数（状态栏实时显示） */
  setActiveCharCount: (count: number) => void
  /**
   * 更新 Tab 内容（标记 dirty）
   * 仅在「用户修改」时调用，会亮起未保存指示灯。
   */
  updateTabContent: (tabId: string, content: string) => void
  /**
   * 静默同步 Tab 内容（不标记 dirty，也不清除 dirty）
   * 用于「AI 生成完成后刷新」、「打开文件刷新」等非用户编辑场景。
   */
  syncTabContent: (tabId: string, content: string) => void
  /**
   * 标记 Tab 已保存（清除 dirty 标记）
   * 在保存成功后调用，使警示灯、Tab 圆点消失。
   */
  markTabSaved: (tabId: string) => void
  /** 开始 inline 会话（A 入口 AI 输出进入会话；同 tab 已有会话则覆盖） */
  beginInlineSession: (tabId: string, session: DiffSession) => void
  /** 更新单子 hunk 决策（决策表 + 组聚合单写路径；未知 subHunkId no-op） */
  updateHunkDecision: (tabId: string, subHunkId: string, decision: 'accepted' | 'rejected') => void
  /** 重置单子 hunk 决策为 pending（误拒/误选恢复；accepted 后须先 doc 层 undo） */
  resetHunkDecision: (tabId: string, subHunkId: string) => void
  /** 结束会话（discard 语义：清 inlineSession；不清 dirty/content——已接受文本保留） */
  endInlineSession: (tabId: string) => void
  /** 清空所有 Tab */
  clearTabs: () => void
}

export const useEditorStore = create<EditorState>()((set, get) => ({
  tabs: [],
  activeTabId: null,
  activeCharCount: 0,

  openFile: (tab) => {
    if (tab.filePath) tab = { ...tab, id: canonicalDocumentLocator(tab.id), filePath: canonicalDocumentLocator(tab.filePath) }
    if (tab.type === 'chapter') {
      const match = /^(?:vela|doc):\/\/draft\/([1-9]\d*)$/.exec(tab.filePath ?? '')
      const docId = match ? Number(match[1]) : tab.docId
      if ((match || !tab.filePath) && docId !== undefined && Number.isSafeInteger(docId) && docId > 0) {
        tab = { ...tab, docId, id: `doc:${docId}`, filePath: `doc://draft/${docId}` }
      }
    }
    // diff 类型每次内容不同，只按 id 精确匹配（不走 filePath 去重）
    // 其他类型（含 review-report）按 filePath + type 去重
    const idOnly = tab.type === 'diff'
    const existing = get().tabs.find((t) =>
      t.id === tab.id ||
      (!idOnly && tab.filePath !== undefined && t.filePath === tab.filePath && t.type === tab.type)
    )
    if (existing) {
      // diff / review-report 每次内容不同，强制更新内容后激活
      if (tab.type === 'diff' || tab.type === 'review-report') {
        set((s) => ({
          tabs: s.tabs.map((t) => t.id === existing.id ? { ...t, ...tab, id: tab.id } : t),
          activeTabId: tab.id,
        }))
      } else {
        // 其他类型 Tab：已打开，更新名称并直接激活。
        // 非 dirty 时刷新内容——打开入口读到的通常是最新 DB/磁盘内容，
        // 不刷新会显示陈旧版本（如定稿后再次打开正式稿 Tab）。
        // 草稿的 dirty 与 inline 会话保留本地正文。
        const contentUpdate = tab.content !== undefined && !existing.dirty && !existing.inlineSession
          ? { content: tab.content }
          : {}
        set((s) => ({
          tabs: s.tabs.map((t) => t.id === existing.id ? { ...t, name: tab.name, ...contentUpdate,
            ...(tab.type === 'tavern' && tab.tavern?.returnTabId !== t.id
              ? { tavern: { ...t.tavern, returnTabId: tab.tavern?.returnTabId } } : {}) } : t),
          activeTabId: existing.id,
        }))
      }
    } else {
      // 新开 Tab
      set((s) => ({
        tabs: [...s.tabs, tab],
        activeTabId: tab.id,
      }))
    }
  },

  closeTab: (tabId) => {
    tabId = canonicalDocumentLocator(tabId)
    const { tabs, activeTabId } = get()
    // pinned Tab 不可关闭
    const target = tabs.find((t) => t.id === tabId)
    if (target?.pinned) return
    const newTabs = tabs.filter((t) => t.id !== tabId)
    set({
      tabs: newTabs,
      activeTabId: activeTabId === tabId
        ? (newTabs.find(tab => tab.id === target?.tavern?.returnTabId)?.id ?? newTabs.at(-1)?.id ?? null)
        : activeTabId,
    })
  },

  setActiveTab: (tabId) => {
    tabId = canonicalDocumentLocator(tabId)
    set({ activeTabId: tabId })
  },

  // 更新当前激活章节字数（状态栏实时显示；切走/关闭章节由 ProseEditorWrapper 卸载时清零）
  setActiveCharCount: (count) => {
    set({ activeCharCount: count })
  },

  updateTabContent: (tabId, content) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => t.id === tabId ? { ...t, content, dirty: true } : t),
    }))
  },

  // 静默刷新内容（不改变 dirty 标记，用于 AI 生成后刷新、打开文件同步等场景）
  syncTabContent: (tabId, content) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => t.id === tabId ? { ...t, content } : t),
    }))
  },

  // 标记 Tab 已保存 —— 清除 dirty 标记，使标题栏警示灯和 Tab 圆点消失
  markTabSaved: (tabId) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => t.id === tabId ? { ...t, dirty: false } : t),
    }))
  },

  // ===== L1 inline 会话（决策态随 tab 持久；doc 文本不进决策表，正文走 content）=====

  beginInlineSession: (tabId, session) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => t.id === tabId ? { ...t, inlineSession: session } : t),
    }))
  },

  // 决策表 + 组级 decision 聚合的单写路径（hunk-model aggregateDecision 唯一调用方）
  updateHunkDecision: (tabId, subHunkId, decision) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || !t.inlineSession) return t
        const session = t.inlineSession
        if (!session.hunks.some(h => h.sub.some(x => x.id === subHunkId))) return t // 未知 subHunkId → no-op
        const decisions = { ...session.decisions, [subHunkId]: decision }
        return {
          ...t,
          inlineSession: {
            ...session,
            decisions,
            hunks: session.hunks.map(h => h.sub.some(x => x.id === subHunkId)
              ? { ...h, decision: aggregateDecision(h.sub, decisions) }
              : h),
          },
        }
      }),
    }))
  },

  resetHunkDecision: (tabId, subHunkId) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || !t.inlineSession) return t
        const session = t.inlineSession
        // 决策表摘除该 subHunkId（strict noUnusedLocals 下避免 rest-omit 解构未用变量，用显式拷贝）
        const rest: typeof session.decisions = {}
        for (const k of Object.keys(session.decisions)) {
          if (k !== subHunkId) rest[k] = session.decisions[k]
        }
        return {
          ...t,
          inlineSession: {
            ...session,
            decisions: rest,
            hunks: session.hunks.map(h => h.sub.some(x => x.id === subHunkId)
              ? { ...h, decision: aggregateDecision(h.sub, rest) }
              : h),
          },
        }
      }),
    }))
  },

  // discard 语义：清 inlineSession（未决建议丢弃）；不清 dirty/content——已接受文本保留走既有保存链路
  endInlineSession: (tabId) => {
    tabId = canonicalDocumentLocator(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) => t.id === tabId ? { ...t, inlineSession: undefined } : t),
    }))
  },

  clearTabs: () => {
    set({ tabs: [], activeTabId: null })
  },
}))
