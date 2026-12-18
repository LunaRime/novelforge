import { useState, useRef, useEffect, useCallback, useMemo, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import CodeMirror, { ReactCodeMirrorRef } from '@uiw/react-codemirror'
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { languages } from '@codemirror/language-data'
import { EditorSelection, EditorState, Transaction } from '@codemirror/state'
import { openSearchPanel, closeSearchPanel, search, searchKeymap } from '@codemirror/search'
import { history, historyKeymap, undo, redo } from '@codemirror/commands'
import { captureExcerpt } from '../../shared/artwork'
import { globalEventBus } from '../../shared/event-bus'
import { ImagePlus, Sparkles, Bold, Underline, Undo2, Redo2, Share2 } from 'lucide-react'
import { handleSaveShortcut } from '../../lib/save-shortcut'
import { cn } from '../../lib/utils'
import { useTranslation } from '../../hooks/useTranslation'
import { t as tStatic } from '../../shared/locale'
import { markdownUnderlineSpans, toggleMarkdownUnderline, UNDERLINE_CLOSE, UNDERLINE_OPEN } from '../../shared/markdown-underline'
import { computeTextStats } from '../../services/text-stats'
import { buildSelectionSession } from '../../services/diff/selection-session'
import { extractPreferencePair, recordPreference } from '../../services/preferences'
import { useEditorStore } from '../../stores/editor-store'
import { useProjectStore } from '../../stores/project-store'
import { draftListScope } from '../../stores/draft-store'
import { useEditorPrefsStore } from '../../stores/editor-prefs-store'
import { useLayoutStore } from '../../stores/layout-store'
import { formatBinding, matchesBinding, shortcutBinding, toCodeMirrorKey, useShortcutStore } from '../../stores/shortcut-store'
import {
  INLINE_ACCEPT_EVENT,
  changesIntersectRanges,
  deriveRangesFromDoc,
  dispatchAcceptChange,
  findRestorableRangeAt,
  inlineAcceptExtensions,
  inlineAcceptField,
  isManualUserEdit,
  setHunkRanges,
} from './codemirror-inline-accept'
import { countUndecided, type SubHunk } from '../../services/diff/hunk-model'
import MarkdownFormatMenu from '../ui/MarkdownFormatMenu'
import { markdownFormatChange, type MarkdownFormat } from '../ui/markdown-format'
import ManuscriptTextTools, { useManuscriptSearchTarget } from './ManuscriptTextTools'
import { InlineAcceptBar } from './InlineAcceptBar'
import { InlineAcceptPopover } from './InlineAcceptPopover'
import './inline-accept.css'
import './novel-editor.css'


const underlineMark = Decoration.mark({ class: 'cm-manuscript-underline' })

function underlineDecorations(view: EditorView): DecorationSet {
  const spans = markdownUnderlineSpans(view.state.doc.toString(), syntaxTree(view.state))
  return Decoration.set(spans.flatMap(({ from, to }) => {
    const start = from + UNDERLINE_OPEN.length
    const end = to - UNDERLINE_CLOSE.length
    return start < end && end > view.viewport.from && start < view.viewport.to ? [underlineMark.range(start, end)] : []
  }))
}

const underlinePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet

  constructor(view: EditorView) {
    this.decorations = underlineDecorations(view)
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = underlineDecorations(update.view)
    }
  }
}, { decorations: plugin => plugin.decorations })

/**
 * 正文段落的视觉扩展（规范：段间距 1em / 当前段落高亮 / 专注模式压暗其它段）。
 *
 * CodeMirror 的 `.cm-line` 对应一个文档行，换行由浏览器在行内折行——因此给
 * 「段落末行」加 padding 不会把折行当成新段落。段落边界仍以空行为准：
 * 下一个文档行为空（或已是末行）即段落结束。
 */
function buildParagraphDecorations(view: EditorView, highlight: boolean): DecorationSet {
  const { doc, selection } = view.state
  const classes = new Map<number, string[]>()

  const addClass = (lineNumber: number, cls: string) => {
    const list = classes.get(lineNumber)
    if (list) {
      if (!list.includes(cls)) list.push(cls)
    } else {
      classes.set(lineNumber, [cls])
    }
  }

  for (const range of view.visibleRanges) {
    const startLine = doc.lineAt(range.from).number
    const endLine = doc.lineAt(range.to).number
    for (let n = startLine; n <= endLine; n++) {
      const line = doc.line(n)
      const isParagraphEnd = n === doc.lines || doc.line(n + 1).text.trim() === ''
      if (isParagraphEnd && line.text.trim() !== '') addClass(n, 'cm-paragraph-end')
    }
  }

  if (highlight) {
    const cursorLine = doc.lineAt(selection.main.head).number
    // 空行上不强行高亮一段空白；光标落在段内才扩张到整段
    if (doc.line(cursorLine).text.trim() !== '') {
      let from = cursorLine
      let to = cursorLine
      while (from > 1 && doc.line(from - 1).text.trim() !== '') from--
      while (to < doc.lines && doc.line(to + 1).text.trim() !== '') to++
      for (let n = from; n <= to; n++) addClass(n, 'cm-focus-paragraph')
    }
  }

  const ranges = [...classes.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([lineNumber, list]) => Decoration.line({ class: list.join(' ') }).range(doc.line(lineNumber).from))

  return Decoration.set(ranges, true)
}

function paragraphVisuals(highlight: boolean) {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildParagraphDecorations(view, highlight)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = buildParagraphDecorations(update.view, highlight)
      }
    }
  }, {
    decorations: (value) => value.decorations,
  })
}

/**
 * 打字机滚动：输入/移动光标后把光标所在行拉到视口垂直 40%。
 *
 * 只在编辑器已有焦点时执行——初次挂载、鼠标滚轮浏览时不应被强行拉回。
 * 鼠标选区变化交给 CodeMirror 的边缘滚动，保持指针与文本的相对位置。
 */
function typewriterScroll() {
  return ViewPlugin.fromClass(class {
    private frame = 0
    update(update: ViewUpdate) {
      if (!update.selectionSet && !update.docChanged) return
      if (this.frame) cancelAnimationFrame(this.frame)
      this.frame = 0
      if (update.transactions.some(transaction => transaction.isUserEvent('select.pointer'))) return
      this.schedule(update.view)
    }
    destroy() {
      if (this.frame) cancelAnimationFrame(this.frame)
    }
    private schedule(view: EditorView) {
      if (!view.hasFocus || view.composing || !view.state.selection.main.empty) return
      this.frame = requestAnimationFrame(() => {
        this.frame = 0
        if (!view.hasFocus || view.composing || !view.state.selection.main.empty) return
        const head = view.state.selection.main.head
        const coords = view.coordsAtPos(head)
        if (!coords) return
        const rect = view.scrollDOM.getBoundingClientRect()
        const target = rect.top + rect.height * 0.4
        const delta = coords.top - target
        if (Math.abs(delta) > 1) view.scrollDOM.scrollTop += delta
      })
    }
  })
}

/** 统计字数（简单字符数统计，包含空格换行等格式符） */
function countWords(text: string): number {
  return text.length
}

/**
 * 流式剥离 <think>...</think> 段（QA 修复 A：openai-provider 把 reasoning_content
 * 包成 <think> 标签流下；编辑器气泡只取最终正文，不向用户展示思考过程）。
 * state.inThink 为跨 chunk 的流式状态（<think>/</think> 标签可能被拆到相邻 chunk）。
 */
function stripThinkStream(chunk: string, state: { inThink: boolean }): string {
  let out = ''
  let i = 0
  while (i < chunk.length) {
    if (!state.inThink) {
      const open = chunk.indexOf('<think>', i)
      if (open < 0) { out += chunk.slice(i); break }
      out += chunk.slice(i, open)
      i = open + '<think>'.length
      state.inThink = true
    } else {
      const close = chunk.indexOf('</think>', i)
      if (close < 0) { i = chunk.length; break }
      i = close + '</think>'.length
      state.inThink = false
    }
  }
  return out
}

// 语法颜色与预览共用主题语义，普通正文保留墨色。
const markdownHighlight = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.heading, class: 'nf-md-heading' },
  { tag: tags.strong, class: 'nf-md-strong' },
  { tag: tags.emphasis, class: 'nf-md-emphasis' },
  { tag: tags.strikethrough, class: 'nf-md-strike' },
  { tag: [tags.link, tags.url], class: 'nf-md-link' },
  { tag: tags.quote, class: 'nf-md-quote' },
  { tag: tags.monospace, class: 'nf-md-code' },
  { tag: [tags.processingInstruction, tags.list], class: 'nf-md-marker' },
]))

export type CodeMirrorEditorProps = {
  content: string
  tabId?: string
  filePath?: string
  editable?: boolean
  onChange?: (content: string) => void
  onSave?: (content: string) => Promise<void> | void
  textToolsHost?: HTMLElement | null
  markdownToolsHost?: HTMLElement | null
  onSaveUnderline?: (before: string, after: string) => Promise<boolean>
  onCharCountChange?: (count: number) => void
  placeholder?: string
  hideStatusBar?: boolean
  mode?: 'document' | 'prose'
  /** 稿纸标题独立于正文，标题加载和排版变化沿用同一编辑实例。 */
  paperHeading?: ReactNode
}

/** AI 段落改写操作 — 接入 RefineParagraphsCommand 的 5 种模式 */
const AI_ACTION_KEYS = ['polish', 'expand', 'shrink', 'style', 'conflict'] as const

function getAIActions(t: (key: string) => string) {
  const labelKeys: Record<string, string> = {
    polish: 'ai.polish', expand: 'ai.expand', shrink: 'ai.shrink', style: 'ai.style', conflict: 'ai.conflict',
  }
  const prompts: Record<string, string> = {
    polish: t('ai.prompt.polish'), expand: t('ai.prompt.expand'), shrink: t('ai.prompt.shrink'), style: t('ai.prompt.style'), conflict: t('ai.prompt.conflict'),
  }
  const colors: Record<string, string> = {
    polish: 'text-[var(--color-info)]', expand: 'text-[var(--color-warning)]', shrink: 'text-purple-400', style: 'text-[var(--color-success)]', conflict: 'text-[var(--color-error)]',
  }
  return AI_ACTION_KEYS.map(k => ({ key: k, label: t(labelKeys[k]), color: colors[k], prompt: prompts[k] }))
}

/* eslint-disable react-refresh/only-export-components */
/**
 * A 收尾落库（Task 5，设计 §4.5 A 来源；白盒导出供 CodeMirrorEditor.inline.test 断言调用序列）。
 * 语义：会话「完成」（浮条 onFinish）→ 仅 vela://draft 且会话有 accepted 时创建 refine revision：
 *   1. R9 修复（现状气泡无 pending 清理 → 反复累积缺陷）：先按 refine-draft.command.ts:88-92
 *      语义清理该草稿既有 pending refine revision，保证同一草稿只留最新一条；
 *   2. db:revision-create（content = 会话最终 doc 实况、userPrompt 带动作标签）——
 *      已接受内容以 doc 为准（doc 是唯一真相，undo 后的 doc 即最终采纳文本，决策表不参与正文合成）；
 *   3. 正文落库不在此处（Ctrl+S/自动保存走 DraftEditor.doSave 现状链路 :102-145）。
 * 无 accepted / 非 vela://draft 宿主 → 仅关会话（不落 revision）。任何 ipc 失败不阻塞会话结束。
 *
 * 重入防护（Task 5 评审 I-1）：双击「完成」/重复调用不得产生第二条并行收尾链——
 * ① per-session in-flight flag（selectionFinishInFlight）：async 链入口（首个 await 前）
 *    登记 sessionId，重复调用直接 return——R9「同一草稿只留一条 pending refine」在双击下也成立；
 * ② endSession 带会话身份检查（endSessionIfSame）：收尾期间若 tab 已被新会话接管
 *    （sessionId 变化），旧链迟到的 finally 不再清场（不破坏中途新建会话）。
 */
const selectionFinishInFlight = new Set<string>()

function resolveHostTab(filePath: string | undefined, tabId?: string) {
  const tabs = useEditorStore.getState().tabs
  if (tabId) return tabs.find(tab => tab.id === tabId)
  return tabs.find(tab => tab.type === 'chapter' && tab.filePath === filePath)
    ?? tabs.find(tab => tab.id === filePath || tab.filePath === filePath)
}

export async function finishSelectionSession(
  filePath: string | undefined,
  docText: string,
  actionLabel?: string,
  tabId?: string,
): Promise<void> {
  const tab = filePath ? resolveHostTab(filePath, tabId) : undefined
  const session = tab?.inlineSession
  const sessionId = session?.sessionId
  // ② 会话身份检查：仅当 tab 仍持同一 inlineSession（sessionId 未变）才 end——旧链
  // finally 迟到时若已开新会话（另一轮「应用为修改建议」）不清场
  const endSessionIfSame = () => {
    if (!tab || !sessionId) return
    const current = useEditorStore.getState().tabs.find(t => t.id === tab.id)?.inlineSession
    if (current && current.sessionId !== sessionId) return
    useEditorStore.getState().endInlineSession(tab.id)
  }
  if (!filePath || !tab || !session || !sessionId) return
  // 非 vela://draft 宿主：完成 = 关会话（Task 4 语义保留；revision 侧链仅 A 入口草稿走）
  if (!filePath.startsWith('vela://draft/')) {
    endSessionIfSame()
    return
  }
  const hasAccepted = session.hunks.some(h => h.sub.some(s => session.decisions[s.id] === 'accepted'))
  if (!hasAccepted) {
    endSessionIfSame() // 全部拒绝/未决：不落 revision
    return
  }
  const draftIdRaw = filePath.slice('vela://draft/'.length)
  if (!/^\d+$/.test(draftIdRaw)) {
    // legacy vela://draft/ch{n}（对齐 DraftEditor.doSave:111 防 NaN 入参）→ 无法定位 DB 草稿：
    // 仅关会话不落 revision（正文仍在 doc，Ctrl+S 保存链兜底）
    endSessionIfSame()
    return
  }
  // ① 重入防护：async 链入口登记（同步完成于首个 await 前），重复调用直接 return
  if (selectionFinishInFlight.has(sessionId)) return
  selectionFinishInFlight.add(sessionId)
  const sourceProject = useProjectStore.getState().currentProject
  const sourceSession = useProjectStore.getState().projectSession
  const assertProject = () => {
    const current = useProjectStore.getState()
    if (!sourceProject || current.currentProject?.path !== sourceProject.path || current.projectSession !== sourceSession) {
      throw new Error(tStatic('error.noProject'))
    }
  }
  try {
    assertProject()
    const draftId = parseInt(draftIdRaw, 10)
    const { ipc } = await import('../../services/ipc-client')
    assertProject()
    const pending = await ipc.invoke('db:revision-get-pending', draftId) as Array<{ id: number }>
    assertProject()
    for (const rev of pending) {
      assertProject()
      await ipc.invoke('db:revision-mark-discarded', rev.id)
      assertProject()
    }
    const nextIdx = await ipc.invoke('db:revision-next-index', draftId) as number
    assertProject()
    await ipc.invoke('db:revision-create', {
      baseDraftId: draftId,
      revisionIndex: nextIdx,
      revisionType: 'refine',
      // i18n（模块级函数无 hook 的 t → 用 locale 的静态 t；箭头 replacer 防 actionLabel 含 $& 语义）
      userPrompt: actionLabel
        ? tStatic('inlineAccept.revisionPromptAction').replace('{action}', () => actionLabel)
        : tStatic('inlineAccept.revisionPrompt'),
      content: docText,
      wordCount: computeTextStats(docText).novelWordCount,
    })
  } catch (e) {
    // 不阻塞会话结束（错误经 console 留痕；Toast 反馈接入留给后续）
    console.error('[inline-accept] revision create failed', e)
  } finally {
    selectionFinishInFlight.delete(sessionId)
    endSessionIfSame()
  }
}

export default function CodeMirrorEditor({
  content,
  tabId,
  filePath,
  editable = true,
  onChange,
  onSave,
  onSaveUnderline,
  textToolsHost,
  markdownToolsHost,
  onCharCountChange,
  mode = 'document',
  paperHeading,
}: CodeMirrorEditorProps) {
  const { t, locale } = useTranslation()
  // 字号和栏宽由样式变量应用，阅读模式开关通过 CodeMirror 扩展更新。
  const proseFontSize = useEditorPrefsStore((s) => s.proseFontSize)
  const measureWidth = useEditorPrefsStore((s) => s.measureWidth)
  const typewriter = useEditorPrefsStore((s) => s.typewriter)
  const paragraphFocus = useEditorPrefsStore((s) => s.paragraphFocus)
  const focusMode = useLayoutStore((s) => s.focusMode)
  const shortcutBindings = useShortcutStore((s) => s.bindings)
  // t 是稳定引用（useCallback []），语言切换时 locale 变化必须重算操作标签/指令（eslint 仅看数据流，误判 locale 不必要）
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const aiActions = useMemo(() => getAIActions(t as (key: string) => string), [t, locale])
  const editorRef = useRef<ReactCodeMirrorRef>(null)

  // 避免状态回路
  const lastEmittedContentRef = useRef(content)
  const [editorContent, setEditorContent] = useState(content)
  const hasEmittedInitialCount = useRef(false)

  // ===== L1 inline 接受会话（Task 4）=====
  // 会话决策态存 editor-store（R5：切 tab/重挂载不丢）；本文档仅订阅 + 派发事务。
  // filePath is a locator; draft tab identity is doc:{draftId}.
  const inlineSession = useEditorStore((s) =>
    filePath ? ((tabId ? s.tabs.find(tab => tab.id === tabId) : s.tabs.find(tab => tab.type === 'chapter' && tab.filePath === filePath) ?? s.tabs.find(tab => tab.filePath === filePath))?.inlineSession ?? null) : null,
  )
  // handleUpdate 以 ref 读会话（避免每次决策更新重建回调）；filePath 对 tab 固定
  const inlineSessionRef = useRef(inlineSession)
  const filePathRef = useRef(filePath)
  const tabIdRef = useRef(tabId)
  useEffect(() => { tabIdRef.current = tabId }, [tabId])
  useEffect(() => { inlineSessionRef.current = inlineSession }, [inlineSession])
  useEffect(() => { filePathRef.current = filePath }, [filePath])

  // 浮层命中状态（点击 pending 区段打开）
  const [activeRange, setActiveRange] = useState<{ hunkIdx: number; subIdx: number } | null>(null)
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null)
  const activeSubId = activeRange && inlineSession
    ? (inlineSession.hunks[activeRange.hunkIdx]?.sub[activeRange.subIdx]?.id ?? null)
    : null
  // 气泡 AI 流式动作标签（A 入口会话收尾 revision.userPrompt 标注「气泡菜单 AI — {动作}」用；
  // 声明须先于 finishSession——其 useCallback 依赖数组在 render 期即时求值）
  const [activeAIAction, setActiveAIAction] = useState<string | null>(null)

  // @uiw/react-codemirror 在自身 useLayoutEffect + setState 后才创建 EditorView 并经 ref 暴露；
  // 首帧 effect 里 editorRef.current?.view 尚不存在 → 用 onCreateEditor 锁存实例触发重渲染，
  // 使会话区间同步 effect 在 view 就绪后必然执行（含「带会话重挂载」路径，R5）
  const [cmView, setCmView] = useState<EditorView | null>(null)
  const searchTarget = useManuscriptSearchTarget(s => s.target?.path === filePath ? s.target : null)
  useEffect(() => {
    if (!cmView || !searchTarget) return
    const frame = requestAnimationFrame(() => {
      if (useManuscriptSearchTarget.getState().target !== searchTarget) return
      if (draftListScope(useProjectStore.getState()) !== searchTarget.scope) {
        useManuscriptSearchTarget.setState({ target: null })
        return
      }
      const text = cmView.state.doc.toString()
      const { query, start } = searchTarget
      const from = text.slice(start, start + query.length) === query ? start : text.indexOf(query)
      if (from >= 0) cmView.dispatch({ selection: { anchor: from, head: from + query.length }, scrollIntoView: true })
      useManuscriptSearchTarget.setState({ target: null })
      cmView.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [cmView, searchTarget])
  // 事件处理器经 ref 取 view（渲染期不访问 ref；cmView state 只作 effect 触发器）
  const cmViewRef = useRef<EditorView | null>(null)
  useEffect(() => { cmViewRef.current = cmView }, [cmView])

  // 会话期间把决策态同步进 CM ranges（begin / 决策变更 / 会话结束 / 重挂载）。
  // accepted 子句已替换入 doc（derive 跳过）；rejected/pending 重 derive 定位；结束 → 清空
  useEffect(() => {
    const view = cmView
    if (!view) return
    const ranges = inlineSession ? deriveRangesFromDoc(inlineSession, view.state.doc.toString()) : []
    view.dispatch({ effects: setHunkRanges.of(ranges) })
  }, [inlineSession, cmView])

  // 程序化连续接受的事务时间：显式递增（R4，防 CM history 500ms 事件合并；
  // 实测 userEvent 非 input.type/delete 亦不合并，时间戳为双保险）
  const acceptTimeRef = useRef(0)
  const nextAcceptTime = useCallback(() => {
    const now = Date.now()
    acceptTimeRef.current = Math.max(now, acceptTimeRef.current + 1)
    return acceptTimeRef.current
  }, [])

  /** 单子 hunk 接受 = 唯一 doc 改写路径：带递增 time + INLINE_ACCEPT_EVENT 的独立事务。
   *  只接受 pending 子句：accepted 已入 doc（区间不在 field）、rejected 属已裁决（v1 恢复走
   *  resetHunkDecision，不在此路径复活）。view 在事件处理器内经 cmViewRef 取（渲染期不访问）。
   *  接受后同步重推 ranges：关闭「dispatch → React effect」间隙——立即 Ctrl+Z 的还原区间
   *  已不在 field（I1：防 undo 被触碰区间判定误判成漂移退出） */
  const applyAcceptSub = useCallback((sub: SubHunk) => {
    const view = cmViewRef.current
    const tabId = resolveHostTab(filePathRef.current, tabIdRef.current)?.id
    if (!view || !tabId) return
    const ranges = view.state.field(inlineAcceptField).ranges
    const r = ranges.find(x => x.id === sub.id)
    if (!r || r.decision !== 'pending') return
    dispatchAcceptChange(view, r, sub.modText, nextAcceptTime())
    useEditorStore.getState().updateHunkDecision(tabId, sub.id, 'accepted')
    const session = useEditorStore.getState().tabs.find(tab => tab.id === tabId)?.inlineSession
    if (session) {
      view.dispatch({ effects: setHunkRanges.of(deriveRangesFromDoc(session, view.state.doc.toString())) })
    }
  }, [nextAcceptTime])

  /** 按序逐个接受（每子句独立事务 → 多步 undo 逐句还原，裁决 4） */
  const acceptSubsInOrder = useCallback((subs: SubHunk[]) => {
    for (const sub of subs) applyAcceptSub(sub)
  }, [applyAcceptSub])

  /** 拒绝 = 纯决策态（无 doc 事务、无 undo 事件）；只翻动当前 pending 的子句 */
  const rejectSubs = useCallback((subs: SubHunk[]) => {
    const tabId = resolveHostTab(filePathRef.current, tabIdRef.current)?.id
    const session = inlineSessionRef.current
    if (!tabId || !session) return
    for (const sub of subs) {
      if (session.decisions[sub.id]) continue // 已有裁决不再翻动
      useEditorStore.getState().updateHunkDecision(tabId, sub.id, 'rejected')
    }
  }, [])

  /** 完成：会话收尾——vela://draft 且有 accepted → finishSelectionSession 落 refine revision
   *  （Task 5，验收 4）；非草稿宿主仅关会话。doc 实况经 cmViewRef 取（渲染期不访问 ref）。
   *  动作标签直接读 activeAIAction state（A 入口会话由某次 AI 动作进入，标签至完成保持不变；
   *  v1 后动作标签定格进会话元数据留给 v1.1）。 */
  const finishSession = useCallback(() => {
    const tabId = resolveHostTab(filePathRef.current, tabIdRef.current)?.id
    const view = cmViewRef.current
    const session = inlineSessionRef.current
    setActiveRange(null)
    setPopoverPos(null)
    if (!tabId) return
    const docText = view ? view.state.doc.toString() : (session?.baseDocSnapshot ?? '')
    void finishSelectionSession(filePathRef.current, docText, activeAIAction ?? undefined, tabIdRef.current)
  }, [activeAIAction])

  /** 关闭：仍有未决修改 → 二次确认；确认后丢弃未决建议并关会话——不落 revision
   *  （discard 语义，设计 §4.5；已接受文本保留在 doc，走 Ctrl+S 保存链） */
  const closeSession = useCallback(async () => {
    const tabId = resolveHostTab(filePathRef.current, tabIdRef.current)?.id
    const session = inlineSessionRef.current
    if (!tabId || !session) return
    const unhandled = countUndecided(session)
    if (unhandled > 0) {
      const { confirm } = await import('../ui/Confirm')
      const ok = await confirm(t('inlineAccept.closeConfirm').replace('{n}', String(unhandled)))
      if (!ok) return
    }
    useEditorStore.getState().endInlineSession(tabId)
    setActiveRange(null)
    setPopoverPos(null)
  }, [t])

  /** 点击未接受区段 → 打开浮层（复用坐标基建思路：selection head + coordsAtPos）。
   *  final review I-1：rejected 划除段同样可点开——浮层内「恢复为待定」撤销误拒
   *  （findRestorableRangeAt 覆盖 pending|rejected；findPendingRangeAt 语义保持不变） */
  const handleDocClick = useCallback(() => {
    const view = editorRef.current?.view
    const session = inlineSessionRef.current
    if (!view || !session) return
    const sel = view.state.selection.main
    if (!sel.empty) return // 拖选（AI 气泡流）不打开 inline 浮层
    const range = findRestorableRangeAt(view, sel.head)
    if (range) {
      const hunkIdx = session.hunks.findIndex(h => h.sub.some(s => s.id === range.id))
      if (hunkIdx < 0) {
        setActiveRange(null)
        setPopoverPos(null)
        return
      }
      const subIdx = session.hunks[hunkIdx].sub.findIndex(s => s.id === range.id)
      const coords = view.coordsAtPos(range.from)
      if (coords) {
        setActiveRange({ hunkIdx, subIdx })
        setPopoverPos({ top: coords.top + 4, left: coords.left })
        return
      }
    }
    setActiveRange(null)
    setPopoverPos(null)
  }, [])

  // 浮层动作：以命名 handler 挂接（避免渲染期 IIFE 闭包触发 react-hooks/refs 保守告警）
  const popoverHunk = inlineSession && activeRange
    ? (inlineSession.hunks[activeRange.hunkIdx] ?? null)
    : null
  const handlePopoverAcceptSelected = useCallback((ids: string[]) => {
    if (!popoverHunk) return
    const subs = ids
      .map(id => popoverHunk.sub.find(s => s.id === id))
      .filter((s): s is SubHunk => !!s)
    if (subs.length === 0) return
    acceptSubsInOrder(subs)
    setActiveRange(null)
    setPopoverPos(null)
  }, [popoverHunk, acceptSubsInOrder])
  const handlePopoverAcceptWhole = useCallback(() => {
    if (!popoverHunk) return
    acceptSubsInOrder(popoverHunk.sub)
    setActiveRange(null)
    setPopoverPos(null)
  }, [popoverHunk, acceptSubsInOrder])
  const handlePopoverReject = useCallback(() => {
    if (!popoverHunk) return
    rejectSubs(popoverHunk.sub)
    setActiveRange(null)
    setPopoverPos(null)
  }, [popoverHunk, rejectSubs])
  /** 恢复误拒子句为待定（final review I-1）：resetHunkDecision → 装饰回 pending，可再接受 */
  const handlePopoverRestoreSub = useCallback((subId: string) => {
    const tabId = resolveHostTab(filePathRef.current, tabIdRef.current)?.id
    if (!tabId) return
    useEditorStore.getState().resetHunkDecision(tabId, subId)
  }, [])
  const handlePopoverClose = useCallback(() => {
    setActiveRange(null)
    setPopoverPos(null)
  }, [])

  // 更新内容
  useEffect(() => {
    // 首次挂载时主动汇报一次字数
    if (!hasEmittedInitialCount.current) {
      onCharCountChange?.(countWords(content))
      hasEmittedInitialCount.current = true
    }

    if (content !== lastEmittedContentRef.current) {
      lastEmittedContentRef.current = content
      const view = editorRef.current?.view
      if (view) {
        // 外部内容同步（切文件/AI 刷新）：手动 dispatch 且不进 undo 历史栈，
        // 否则用户 Ctrl+Z 会先撤销"整文替换"而非自身编辑。
        // ReactCodeMirror 的受控 value 同步（esm/useCodeMirror.js value effect）
        // 只标记 ExternalChange 防止 onChange 回显，未带 addToHistory:false，
        // 整文替换事务会进入 undo 栈。
        // 不带 selection：CodeMirror 自动 clamp 越界光标，保留原有受控同步的光标语义，
        // 避免强制 anchor:0 导致切文件后光标跳文件头（用户可感知回归）。
        // 注：使用 annotation 形式而非 TransactionSpec 的 addToHistory 快捷字段——
        // 该快捷字段由 state 6.8+ 的 update() 转换（6.7.1 运行时静默忽略，
        // 行为级测试实测），annotation 形式在两版语义等价且由 @codemirror/commands
        // 的 historyField.update 直接识别。
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: content },
          annotations: [Transaction.addToHistory.of(false)],
          scrollIntoView: true,
        })
      } else {
        setEditorContent(content)
      }
      // 内容经由外部变动（例如打开新文件）
      onCharCountChange?.(countWords(content))
    }
  }, [content, onCharCountChange])

  // ===== Bubble Menu 逻辑 =====
  const [bubbleOpen, setBubbleOpen] = useState(false)
  const [bubblePos, setBubblePos] = useState({ top: 0, left: 0 })
  const [aiResult, setAiResult] = useState<string | null>(null)
  // AI 流式缓冲：chunk 高频到达，逐片 setState 会高频重渲染编辑器阻塞主线程
  // （同 workflow-store 教训）→ 50ms 时间间隔硬约束，纯时间驱动
  const aiBufferRef = useRef('')
  const aiLastFlushRef = useRef(0)
  // 流式 think 剥离的跨 chunk 状态（每次 handleAIAction 开始重置）
  const thinkStreamRef = useRef({ inThink: false })
  // 当前流式请求 id（供「停止生成」取消；流结束可空）
  const aiRequestIdRef = useRef<string | null>(null)
  // 是否流式生成中（决定气泡显示「停止」按钮，QA 修复 C）
  const [aiGenerating, setAiGenerating] = useState(false)
  const [loadingDots, setLoadingDots] = useState('.')
  const [selectionRange, setSelectionRange] = useState<{ from: number, to: number } | null>(null)
  const [savingUnderline, setSavingUnderline] = useState(false)
  const canUnderline = editable || (mode === 'prose' && !!onSaveUnderline)

  const formatMarkdown = (format: MarkdownFormat) => {
    const view = editorRef.current?.view
    if (!view || view.state.readOnly) return
    const { from, to } = view.state.selection.main
    const { anchor, head, ...changes } = markdownFormatChange(view.state.doc.toString(), from, to, format)
    view.dispatch({ changes, selection: { anchor, head }, userEvent: 'input.format' })
    view.focus()
  }

  const handleUnderline = async () => {
    const view = editorRef.current?.view
    if (!view || !canUnderline || savingUnderline) return
    const selected = view.state.selection.main
    const document = view.state.doc
    const source = document.toString()
    const markers = toggleMarkdownUnderline(source, selected.from, selected.to)
    if (markers.length === 0) return

    const changes = view.state.changes(markers)
    const start = changes.mapPos(selected.from, 1)
    const end = changes.mapPos(selected.to, -1)
    const selection = selected.anchor <= selected.head ? EditorSelection.single(start, end) : EditorSelection.single(end, start)
    if (!editable && onSaveUnderline) {
      setSavingUnderline(true)
      try {
        const saved = await onSaveUnderline(source, changes.apply(document).toString())
        if (saved && editorRef.current?.view === view && view.state.doc === document) {
          view.dispatch({ changes, selection: view.state.selection.main.eq(selected) ? selection : undefined,
            annotations: Transaction.addToHistory.of(false) })
        }
      } finally {
        setSavingUnderline(false)
      }
      return
    }

    view.dispatch({ changes, selection })
  }
  // 偏好记忆：AI 接受快照（检测用户后续手动修改 → 记录替换对）
  const aiAcceptedRef = useRef<{ aiText: string } | null>(null)

  // 检测用户是否手动修改了 AI 接受的内容，提取并记录替换对（偏好记忆）
  const detectPreferenceChange = useCallback(() => {
    const acc = aiAcceptedRef.current
    if (!acc || !editorRef.current?.view) return
    const doc = editorRef.current.view.state.doc.toString()
    // AI 文本仍完整存在 → 用户改的是别处，保留快照继续等待
    if (doc.includes(acc.aiText)) return
    aiAcceptedRef.current = null // 每次 AI 接受只检测一次
    // AI 文本被修改 → 定位（开头 15 字锚点；开头被改则用结尾锚点）→ 提取替换对
    const head = acc.aiText.slice(0, 15)
    const tail = acc.aiText.slice(-15)
    let pos = doc.indexOf(head)
    if (pos < 0 && head.length >= 15) {
      const tailPos = doc.indexOf(tail)
      if (tailPos < 0) return
      pos = tailPos - (acc.aiText.length - tail.length)
      if (pos < 0) return
    }
    if (pos < 0) return
    // 取 AI 原文等长（放宽 24 字容纳扩写）的区段 → 前后缀匹配提取差异
    const userSegment = doc.slice(pos, pos + acc.aiText.length + 24)
    const pair = extractPreferencePair(acc.aiText, userSegment)
    if (!pair) return
    void recordPreference(pair.ai, pair.user)
  }, [])

  useEffect(() => {
    if (aiResult === '') {
      const timer = setInterval(() => setLoadingDots(d => d.length >= 3 ? '.' : d + '.'), 400)
      return () => clearInterval(timer)
    }
  }, [aiResult])

  const handleUpdate = useCallback((v: ViewUpdate) => {
    if (v.docChanged) {
      // L1 inline 会话（R6 + 评审 I1）：任何「非会话知情」的 doc 改动都视为漂移并退出会话——
      // (a) 真实 CM 输入（input.*/delete.*/move.*/indent.* userEvent；区间内输入已被
      //     changeFilter 拦截，能到 doc 的必在区间外，偏移基准同样失效）；
      // (b) 无 userEvent 的程序化改动（Bold/Tab/气泡替换等）若 changes 触碰当前
      //     pending/rejected 区间——读该事务 startState 的 field（改动后映射可能已使区间
      //     塌缩，无法用 v.state 判定）。
      // 豁免：自身接受（INLINE_ACCEPT_EVENT）、外部同步（addToHistory:false）、undo/redo
      // （history 事务无输入类 userEvent，且其还原的已接受区间在接受后已被同步重推清除，
      //  不触碰剩余 pending/rejected → 不误判退出——「撤销自身接受不退出」用例锁定）。
      const session = inlineSessionRef.current
      if (session && filePathRef.current) {
        const tr = v.transactions[v.transactions.length - 1]
        const userEvent = tr?.annotation(Transaction.userEvent)
        const isExternal = tr?.annotation(Transaction.addToHistory) === false
        if (tr && userEvent !== INLINE_ACCEPT_EVENT && !isExternal) {
          const preRanges = tr.startState.field(inlineAcceptField).ranges
          const drift = isManualUserEdit(userEvent) || changesIntersectRanges(tr, preRanges)
          if (drift) {
            // final review M-1：清浮层状态——否则旧 activeRange/popoverPos 会在
            // 下一会话 begin 时（无点击）复活错位的旧浮层
            setActiveRange(null)
            setPopoverPos(null)
            const targetTab = resolveHostTab(filePathRef.current, tabIdRef.current)
            if (targetTab) useEditorStore.getState().endInlineSession(targetTab.id)
            void import('../ui/Toast').then(({ toast }) => {
              toast.info(t('inlineAccept.manualEditExit'))
            })
          }
        }
      }

      const newText = v.state.doc.toString()
      lastEmittedContentRef.current = newText
      onChange?.(newText)

      const cnt = countWords(newText)
      onCharCountChange?.(cnt)

      // 偏好记忆：检测用户手动修改 AI 接受的内容
      detectPreferenceChange()
    }

    if (v.selectionSet || v.docChanged || v.geometryChanged) {
      const sel = v.state.selection.main
      if (sel.empty || sel.to - sel.from < 1) {
        setBubbleOpen(false)
        setSelectionRange(null)
      } else {
        setSelectionRange({ from: sel.from, to: sel.to })
        // 交由下方的 useEffect 进行精准防越界座标计算与位置同步
        // 正式稿可加下划线或捕获选段，配图不会修改正文。
        if (!aiResult && (editable || canUnderline)) {
          setBubbleOpen(true)
        }
      }
    }
  }, [onChange, onCharCountChange, aiResult, detectPreferenceChange, t, editable, canUnderline])

  // Bubble Menu：Escape 关闭（原 InlineAIToolbar 的键盘关闭特性）
  useEffect(() => {
    if (!bubbleOpen) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBubbleOpen(false)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [bubbleOpen])

  // 监听滚动与缩放，实时更新 Bubble Menu 坐标
  useEffect(() => {
    if (!bubbleOpen || !selectionRange || !editorRef.current?.view) return;

    const view = editorRef.current.view;
    const scrollDOM = view.scrollDOM;

    let rafId: number;

    const updatePosition = () => {
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !view.contentDOM.contains(sel.anchorNode) ||
          !view.contentDOM.contains(sel.focusNode)) {
        const coords = view.coordsAtPos(selectionRange.from)
        if (coords) {
          setBubblePos({ top: Math.max(60, coords.top - 8), left: coords.left })
        } else {
          setBubbleOpen(false)
        }
        return
      }

      const rect = sel.getRangeAt(0).getBoundingClientRect()
      if (rect.width === 0) {
        const coords = view.coordsAtPos(selectionRange.from)
        if (coords) setBubblePos({ top: Math.max(60, coords.top - 8), left: coords.left })
        else setBubbleOpen(false)
        return
      }
      const viewRect = scrollDOM.getBoundingClientRect()

      // 判断选区是否整体完全在视口之外
      if (rect.bottom < viewRect.top || rect.top > viewRect.bottom) {
        setBubbleOpen(false)
        return
      }

      // 气泡的底边留在选区上方。长选区卷出视口后锚定稿纸首行上沿。
      const top = Math.max(60, Math.max(rect.top, viewRect.top) - 8)
      setBubblePos({ top, left: rect.left + rect.width / 2 })
    }

    const onScrollOrResize = () => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(updatePosition)
    }

    scrollDOM.addEventListener('scroll', onScrollOrResize, { passive: true })
    window.addEventListener('resize', onScrollOrResize, { passive: true })

    // 初始化计算需要等待 CM 渲染映射完成，确保获取到正确的 DOM Range
    rafId = requestAnimationFrame(updatePosition)

    return () => {
      scrollDOM.removeEventListener('scroll', onScrollOrResize)
      window.removeEventListener('resize', onScrollOrResize)
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [bubbleOpen, selectionRange])

  // 主题配置
  const cmTheme = useMemo(() => EditorView.theme({
    "&": {
      height: "100%",
      // prose/document 都是写作场景，使用写作字体
      // 其他模式（如代码等）继承父元素 UI 字体
      fontSize: mode === 'prose' ? 'var(--prose-font-size)' : "14px",
      backgroundColor: "transparent",
      fontFamily: (mode === 'prose' || mode === 'document') ? "var(--font-writing)" : "inherit"
    },
    ".cm-scroller": {
      overflow: "auto",
      overflowY: mode === 'prose' ? 'scroll' : 'auto',
      paddingBottom: mode === 'prose' ? '0' : "100px",
      paddingInline: mode === 'prose' ? 'var(--prose-gutter)' : '0',
      fontFamily: (mode === 'prose' || mode === 'document') ? "var(--font-writing)" : "inherit"
    },
    ".cm-content": {
      width: "100%",
      // 作者设置给出内容栏宽上限，窄窗口继续按可用宽度排版。
      maxWidth: 'var(--prose-measure)',
      margin: "0 auto",
      padding: mode === 'prose' ? 'var(--prose-body-start) var(--prose-inset) 100px' : "40px",
      backgroundColor: mode === 'prose' ? 'var(--color-editor-bg)' : 'transparent',
      minHeight: mode === 'prose' ? '100%' : 'auto',
      boxSizing: 'border-box',
      lineHeight: "1.8",
      color: "var(--color-text)",
      caretColor: "var(--color-accent)",
      // 段间距 1em（由段落末行 decoration 实现，不影响段内折行）
      fontSize: "inherit",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-activeLine": { backgroundColor: "transparent" },
    // 原生选区沿文字绘制，在折行时保留稿纸两侧的留白。
    ".cm-content::selection, .cm-content ::selection": { backgroundColor: "var(--color-editor-selection)" },
    ".cm-line": { padding: "0", transition: "opacity 140ms ease, background-color 140ms ease" },
    ".cm-line.cm-paragraph-end": { paddingBottom: "1em" },
    ".cm-line.cm-focus-paragraph": {
      backgroundColor: "color-mix(in srgb, var(--color-accent) 6%, transparent)",
      boxShadow: "inset 2px 0 0 color-mix(in srgb, var(--color-accent) 55%, transparent)",
    },
    // 专注模式：当前段保持全亮，其余段压暗（iA Writer 的「只看见这一段」）
    "&.cm-focus-writing .cm-line": { opacity: "0.52" },
    "&.cm-focus-writing .cm-line.cm-focus-paragraph": { opacity: "1" },
  }), [mode])

  // 构建扩展
  const extensions = useMemo(() => {
    const exts = [
      history(),                    // 撤销/重做历史记录
      search({ top: true }),
      EditorView.lineWrapping,
      keymap.of([
        // 撤销/重做：默认历史键位由设置里的动态绑定替换；Ctrl+Shift+Z 作为重做副键保留
        { key: toCodeMirrorKey(shortcutBinding('undo', shortcutBindings)), run: undo },
        { key: toCodeMirrorKey(shortcutBinding('redo', shortcutBindings)), run: redo },
        ...(toCodeMirrorKey(shortcutBinding('redo', shortcutBindings)) === 'Mod-Shift-z'
          || toCodeMirrorKey(shortcutBinding('undo', shortcutBindings)) === 'Mod-Shift-z'
          ? []
          : [{ key: 'Mod-Shift-z', run: redo }]),
        ...historyKeymap.filter((binding) => !['Mod-z', 'Mod-y', 'Mod-Shift-z'].includes(binding.key ?? '')),
        // 查找主键由外部 capture 处理（支持改键）；F3 / Mod-g 等次键保留
        ...searchKeymap.filter((binding) => binding.key !== 'Mod-f'),
        {
          key: 'Tab',
          run: (target) => {
            // 插入两个 em 空格（U+2003）= 2em = 标准中文首行缩进两字符宽
            // 使用 \u2003 而非 \u3000（全角空格），因为 em 空格在任何 Unicode 字体下
            // 都精确等于 1em，不依赖 CJK 字体加载
            target.dispatch({
              changes: { from: target.state.selection.main.head, insert: '\u2003\u2003' },
              selection: { anchor: target.state.selection.main.head + 2 }
            })
            return true
          }
        }
      ]),
      // 键使用 CodeMirror 查找面板的原始短语，显示文本走应用字典。
      EditorState.phrases.of({
        Find: t('search.find'),
        Replace: t('search.replace'),
        replace: t('search.replace'),
        'replace all': t('search.replaceAll'),
        next: t('search.next'),
        previous: t('search.previous'),
        all: t('search.selectAll'),
        'match case': t('search.matchCase'),
        regexp: t('search.regex'),
        'by word': t('search.wholeWord'),
        close: t('search.close'),
      })
    ]
    // L1 inline 接受（Task 4）：StateField 常驻但无会话时空值零可见影响（R3）；
    // 会话期由 setHunkRanges effect 动态驱动，无需 reconfigure
    exts.push(...inlineAcceptExtensions())
    if (mode === 'document' || mode === 'prose') {
      exts.push(markdown({ base: markdownLanguage, codeLanguages: languages }), markdownHighlight, underlinePreview)
    }
    // 正文排版扩展只在 prose 生效：文档/架构编辑器保持紧凑，不抢文字工作区的视觉节奏
    if (mode === 'prose') {
      // 段间距始终有；当前段高亮/压暗只属于专注模式（规范：专注模式隐藏面板 + 当前段落高亮）
      const focusParagraph = focusMode && paragraphFocus
      exts.push(paragraphVisuals(focusParagraph))
      if (typewriter) exts.push(typewriterScroll())
      if (focusParagraph) exts.push(EditorView.editorAttributes.of({ class: 'cm-focus-writing' }))
    }
    return exts
    // t 的引用保持稳定，语言切换时仍需更新 CodeMirror 短语。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, paragraphFocus, typewriter, focusMode, shortcutBindings, t, locale, editable])

  // AI 菜单处理（流式调用，实时显示生成内容）
  const handleAIAction = async (prompt: string, _actionKey: string) => {
    try {
      if (!selectionRange || !editorRef.current?.view) return
      const view = editorRef.current.view
      const selectedText = view.state.sliceDoc(selectionRange.from, selectionRange.to)

      const { useLLMStore } = await import('../../stores/llm-store')

      // 初始化流式内容
      setActiveAIAction(aiActions.find(a => a.key === _actionKey)?.label || 'AI')
      setAiResult('')
      aiBufferRef.current = ''
      aiLastFlushRef.current = 0 // 0 = 首块立即 flush
      thinkStreamRef.current = { inThink: false } // 重置 think 剥离状态
      setAiGenerating(true)

      // 流式结束收尾（QA 修复 C：generateStream 的 await 只等到「发起请求」返回，
      // 实际流经 llm:stream-done 事件；onDone 才是真正完成点——顺带修正既有
      // 「末尾 flush 残留」在 await 后立即执行而吞掉尾块的问题）
      const finishStream = () => {
        if (aiBufferRef.current) {
          setAiResult(prev => (prev ?? '') + aiBufferRef.current)
          aiBufferRef.current = ''
        }
        aiRequestIdRef.current = null
        setAiGenerating(false)
      }

      const requestId = await useLLMStore.getState().generateStream(
        [
          { role: 'system', content: t('ai.systemPrompt') },
          { role: 'user', content: `要求：${prompt}\n\n文本：\n${selectedText}` },
        ],
        {
          onChunk: (chunk) => {
            // QA 修复 A：剥离 <think> 思考段（只向用户展示最终正文）
            const filtered = stripThinkStream(chunk, thinkStreamRef.current)
            if (!filtered) return
            aiBufferRef.current += filtered
            if (Date.now() - aiLastFlushRef.current >= 50) {
              setAiResult(prev => (prev ?? '') + aiBufferRef.current)
              aiBufferRef.current = ''
              aiLastFlushRef.current = Date.now()
            }
          },
          onDone: () => finishStream(),
          onError: () => {
            setAiResult(t('error.genFailed'))
            finishStream()
          },
        }
      )
      aiRequestIdRef.current = requestId
    } catch (e) {
      console.error(e)
      setAiResult(t('error.genFailed'))
      setAiGenerating(false)
    }
  }

  /** 停止当前流式生成（QA 修复 C 的「停止」按钮）：取消请求并结束生成态 */
  const handleStopAI = async () => {
    const requestId = aiRequestIdRef.current
    if (requestId) {
      const { useLLMStore } = await import('../../stores/llm-store')
      await useLLMStore.getState().cancelGeneration(requestId)
    }
    aiRequestIdRef.current = null
    setAiGenerating(false)
  }

  /** 生成章节分享卡：先弹保存对话框（用户手势立即响应）→ LLM 摘要 → 卡片 → 截图 → 写入 */
  const handleShareCard = async () => {
    try {
      if (!selectionRange || !editorRef.current?.view) return
      const selectedText = editorRef.current.view.state.sliceDoc(selectionRange.from, selectionRange.to)
      if (!selectedText.trim()) return

      const { ipc } = await import('../../services/ipc-client')
      const outPath = await ipc.invoke('dialog:save-file', { defaultName: 'Threadwren-Share-Card.png' })
      if (!outPath) return

      const { useLLMStore } = await import('../../stores/llm-store')
      const res = await useLLMStore.getState().generate(
        [
          { role: 'system', content: t('ai.systemPrompt') },
          { role: 'user', content: `${t('ai.prompt.shareSummary')}\n\n片段：\n${selectedText.slice(0, 4000)}` },
        ],
        undefined,
        { temperature: 0.2, responseFormat: { type: 'json_object' } },
      )
      if (!res.success || !res.content) throw new Error(res.error || 'empty response')

      let parsed: { summary?: string; quote?: string }
      try {
        parsed = JSON.parse(res.content) as { summary?: string; quote?: string }
      } catch {
        throw new Error('summary parse failed')
      }
      if (!parsed.summary) throw new Error('no summary in response')

      const { buildShareCardHTML } = await import('../../services/share-card')
      const { toast } = await import('../ui/Toast')
      // 卡片标题：物理文件取文件名（去扩展名）；vela:// 伪协议用品牌名
      const fileName = filePath && !filePath.startsWith('vela:')
        ? filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '')
        : ''
      const html = buildShareCardHTML({
        title: fileName || 'Threadwren',
        meta: '',
        summary: parsed.summary,
        quote: parsed.quote ?? '',
      })

      const shot = await ipc.invoke('report:render-html', html)
      if (!shot.success || !shot.png) throw new Error(shot.error || 'render failed')
      const saved = await ipc.invoke('fs:write-buffer', outPath, shot.png)
      if (!saved.success) throw new Error(saved.error || 'write failed')
      toast.success(t('shareCard.saveSuccess').replace('{path}', outPath))
    } catch (e) {
      const { toast } = await import('../ui/Toast')
      toast.error(t('shareCard.saveFailed').replace('{error}', String(e)))
    }
  }

  /** A 入口（Task 5）：AI 流式结果「应用为修改建议」→ 进入 inline 会话，不再整段替换。
   *  - buildSelectionSession 选区级对齐：AI 输出与选区等价 → toast 提示并清态（无改动不进会话）；
   *  - 进会话后 doc 保持原样（验收 1/2——原文不变、pending 区装饰由 Task 4 浮层接管）；
   *  - revision 落库移至会话收尾 finishSelectionSession（验收 4：恰一条 + R9 旧 pending 清理）；
   *  - 偏好记忆快照（aiAcceptedRef 旧整段替换链路）在新路径不适用：detectPreferenceChange 保留
   *    但不再写快照（接受在会话内逐句发生），偏好记忆链留 v1.1 评估。 */
  const handleAcceptAI = async () => {
    // 只读态不得落入写路径（含 inline 会话）：气泡可能存在残留，这里再守一道
    if (!editable) {
      const { toast } = await import('../ui/Toast')
      toast.warning(t('editor.readonlyNoEdit'))
      handleRejectAI()
      return
    }
    if (selectionRange && aiResult && editorRef.current?.view) {
      const view = editorRef.current.view
      // v1 仅 DraftEditor（必带 filePath）接入；无 filePath 的宿主无法挂会话 → toast 拒绝
      // （不回退旧整段替换——L1 已把入口语义改为「建议先行」，设计 §4.7 范围）
      if (!filePath) {
        const { toast } = await import('../ui/Toast')
        toast.error(t('error.unknownError'))
        handleRejectAI()
        return
      }
      const session = buildSelectionSession(
        view.state.doc.toString(), selectionRange.from, selectionRange.to, aiResult,
      )
      if (!session) {
        // AI 输出与选区等价（无改动可进会话——Task 1 reviewer 归一化零重叠语义）
        const { toast } = await import('../ui/Toast')
        toast.info(t('inlineAccept.noChanges'))
        handleRejectAI()
        return
      }
      // 进会话：doc 保持原样（验收 1/2）——会话 action 标签由 finishSession 读 activeAIAction
      const targetTab = resolveHostTab(filePath, tabId)
      if (!targetTab) return
      useEditorStore.getState().beginInlineSession(targetTab.id, session)
      setAiResult(null)
      setBubbleOpen(false)
    }
  }

  const handleRejectAI = () => {
    setAiResult(null)
    setBubbleOpen(false)
  }

  // 固定 basicSetup 内存引用，防止 React 每次渲染生成新对象导致内部扩展被重载（搜索框消失的罪魁祸首）
  const cmBasicSetup = useMemo(() => ({
    lineNumbers: false,
    foldGutter: false,
    dropCursor: false,
    allowMultipleSelections: false,
    drawSelection: false,
    highlightSelectionMatches: false,
    indentOnInput: false,
    highlightActiveLine: false,
    highlightActiveLineGutter: false,
    // 写作正文不要浏览器拼写检查的红色波浪线
    spellcheck: false,
    searchKeymap: false,
  }), [])

  return (
    <div className={`relative h-full flex flex-col min-h-0${mode === 'prose' ? ' nf-prose-editor' : ''}`}
      style={{
        '--prose-font-size': `${proseFontSize}px`,
        '--prose-measure': `${measureWidth}px`,
      } as CSSProperties}
      onKeyDownCapture={(e) => {
        // 全局捕获 Ctrl+F 实现搜索框 Toggle（解决搜索框内焦点时快捷键失效的问题）
        if (matchesBinding(e.nativeEvent, shortcutBinding('find', shortcutBindings))) {
          e.preventDefault()
          e.stopPropagation()
          const view = editorRef.current?.view
          if (view) {
            const searchPanel = view.dom.querySelector('.cm-search')
            if (searchPanel) {
              closeSearchPanel(view)
              view.focus()
            } else {
              openSearchPanel(view)
            }
          }
        }
      }}
      onKeyDown={onSave ? event => handleSaveShortcut(event, () => onSave(lastEmittedContentRef.current), editable) : undefined}
      onClick={(e) => {
        // L1 inline（Task 4）：仅 CM 正文点击驱动 pending 段点击 → 打开/切换接受浮层
        // （浮条/浮层/气泡按钮的点击不落在 .cm-content 内，不触发）
        const target = e.target as HTMLElement
        if (target && typeof target.closest === 'function' && target.closest('.cm-content')) {
          handleDocClick()
        }
      }}>
      {markdownToolsHost && editable && createPortal(<MarkdownFormatMenu onFormat={formatMarkdown} />, markdownToolsHost)}
      {textToolsHost && cmView && createPortal(<ManuscriptTextTools key={filePath} view={cmView} />, textToolsHost)}
      {mode === 'prose' && paperHeading && (
        <div className="nf-prose-heading-gutter">
          <header className="nf-prose-heading">{paperHeading}</header>
        </div>
      )}
      <div className="flex-1 relative min-h-0 overflow-hidden"
        onMouseDown={() => {
          // 点击空白处关闭 Bubble Menu
          if (aiResult) return;
          // setBubbleOpen(false) 交给 handleUpdate 里面的 selection empty 判断即可
        }}>
        <div className="absolute inset-0">
          <CodeMirror
            ref={editorRef}
            value={editorContent}
            height="100%"
            className="h-full allow-select"
            theme={cmTheme}
            extensions={extensions}
            readOnly={!editable}
            basicSetup={cmBasicSetup}
            onUpdate={handleUpdate}
            onCreateEditor={(view) => setCmView(view)}
          />
        </div>
      </div>

      {/* Bubble Menu（选中工具栏：撤销/重做/加粗/AI + 预览面板）。
          旧 InlineAIToolbar 已废弃移除——曾与它同位置同时渲染造成双弹窗 */}
      {bubbleOpen && bubblePos.top !== 0 && (
        <div
          className="fixed z-[var(--z-overlay)] flex items-center gap-0.5 p-1 rounded-xl border select-none shadow-[var(--shadow-popover)] transform -translate-x-1/2 -translate-y-full"
          style={{
            top: bubblePos.top,
            left: bubblePos.left,
            backgroundColor: 'var(--color-sidebar)',
            borderColor: 'var(--color-border)',
          }}
          onMouseDown={(e) => e.preventDefault()} // 防止编辑器失焦
        >
          {aiResult !== null ? (
            <div className="w-[360px] p-2 flex flex-col">
              <div
                className="text-2xs mb-1.5 font-medium flex items-center gap-1"
                style={{ color: 'var(--color-text-muted)' }}
              >
                <Sparkles size={11} style={{ color: 'var(--color-accent)' }} /> {activeAIAction ? t('codeEditor.previewSuffix').replace('{action}', activeAIAction) : t('codeEditor.aiPreview')}
              </div>
              {/* 内容区：独立滚动（QA 修复 C：内容长时按钮不被推出可视区） */}
              <div className="max-h-[180px] overflow-y-auto">
                {aiResult === '' ? (
                  <div
                    className="text-xs leading-relaxed mb-3"
                    style={{ color: 'var(--color-text-muted)' }}
                  >
                    {t('status.generating')} {loadingDots}
                  </div>
                ) : (
                  <div
                    className="text-xs whitespace-pre-wrap leading-relaxed mb-3"
                    style={{ color: 'var(--color-text-secondary)' }}
                  >
                    {aiResult}
                  </div>
                )}
              </div>
              {/* 按钮区固定可见（不随内容滚动） */}
              <div className="flex items-center gap-2 justify-end pt-1.5 border-t"
                style={{ borderColor: 'var(--color-border)' }}>
                {aiGenerating ? (
                  <button
                    className="px-2.5 py-1 text-xs rounded-md transition-colors"
                    style={{ border: '1px solid var(--color-border)', color: 'var(--color-error)' }}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                    onClick={handleStopAI}
                  >{t('action.stop')}</button>
                ) : (
                  <>
                    <button
                      className="px-2.5 py-1 text-xs rounded-md transition-colors"
                      style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}
                      onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                      onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                      onClick={handleRejectAI}
                    >{t('editor.cancel')}</button>
                    <button
                      // disabled 此前**没有任何视觉降级**（类名里无 disabled: 变体），
                      // 按钮看起来可点、点了没反应 —— 用户只会以为功能坏了
                      className="px-2.5 py-1 text-xs rounded-md font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      style={{ backgroundColor: 'var(--color-accent)', color: 'var(--color-text)' }}
                      onMouseEnter={e => { if (!e.currentTarget.disabled) e.currentTarget.style.opacity = '0.9' }}
                      onMouseLeave={e => { e.currentTarget.style.opacity = '1' }}
                      disabled={aiResult === ''}
                      onClick={handleAcceptAI}
                    >{t('inlineAccept.applyAsSuggestion')}</button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* 撤销 / 重做（Ctrl+Z / Ctrl+Y） */}
              {editable && (
                <>
                  <button
                    className="p-1 rounded"
                    title={`${t('shortcut.undo')} (${formatBinding(shortcutBinding('undo', shortcutBindings))})`}
                    aria-label={t('shortcut.undo')}
                    style={{ color: 'var(--color-text-secondary)' }}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                    onClick={() => {
                      const view = editorRef.current?.view
                      if (view) undo(view)
                    }}
                  ><Undo2 size={14} /></button>
                  <button
                    className="p-1 rounded"
                    title={`${t('shortcut.redo')} (${formatBinding(shortcutBinding('redo', shortcutBindings))})`}
                    aria-label={t('shortcut.redo')}
                    style={{ color: 'var(--color-text-secondary)' }}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                    onClick={() => {
                      const view = editorRef.current?.view
                      if (view) redo(view)
                    }}
                  ><Redo2 size={14} /></button>
                  <div className="w-[1px] h-3 mx-1" style={{ backgroundColor: 'var(--color-border)' }} />
                </>
              )}
              {editable && (
                <>
                  <button
                    className="p-1 rounded"
                    title={t('editor.bold')}
                    aria-label={t('editor.bold')}
                    style={{ color: 'var(--color-text-secondary)' }}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                    onClick={() => formatMarkdown('bold')}
                  ><Bold size={14} /></button>
                </>
              )}
              {editable && <MarkdownFormatMenu compact onFormat={formatMarkdown} />}
              {filePath?.startsWith('vela://draft/') && <button type="button" className="grid size-8 place-items-center rounded hover:bg-[var(--color-hover)]"
                aria-label={t('art.select')} data-tooltip={t('art.select')} onMouseDown={e => e.preventDefault()}
                onClick={async () => {
                  const view = editorRef.current?.view
                  const tab = resolveHostTab(filePath, tabId)
                  const token = useProjectStore.getState().currentProject?.writeToken
                  if (!view || view.composing || !tab || !token) return
                  const { from, to } = view.state.selection.main
                  if (from === to) return
                  const excerpt = await captureExcerpt(view.state.doc.toString(), from, to, filePath, tab.chapterNumber ?? 0, !!tab.dirty)
                  setBubbleOpen(false)
                  globalEventBus.emit('OPEN_ARTWORK', { token, excerpt })
                }}><ImagePlus size={14} aria-hidden="true" /></button>}
              {canUnderline && (
                <button type="button"
                  className="grid size-8 place-items-center rounded text-[var(--color-text-secondary)] hover:bg-[var(--color-hover)] disabled:opacity-50 pointer-coarse:size-11"
                  aria-label={t('editor.underline')}
                  data-tooltip={t('editor.underline')}
                  disabled={savingUnderline}
                  onClick={() => void handleUnderline()}
                ><Underline size={14} aria-hidden="true" /></button>
              )}
              {editable && (
                <>
                  <div className="w-[1px] h-3 mx-1" style={{ backgroundColor: 'var(--color-border)' }} />
                  <div
                    className="flex items-center gap-0.5 pl-0.5 pr-1 text-2xs"
                    style={{ color: 'var(--color-text-muted)' }}
                  >
                    <Sparkles size={11} />AI
                  </div>
                  {aiActions.map(action => (
                    <button
                      key={action.key}
                      className={cn('p-1.5 rounded flex items-center gap-1 transition-colors', action.color)}
                      onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                      onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                      onClick={() => handleAIAction(action.prompt, action.key)}
                    >
                      <span className="text-2xs">{action.label}</span>
                    </button>
                  ))}
                  <button
                    className="p-1.5 rounded transition-colors"
                    title={t('shareCard.generate')}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--color-hover)')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                    onClick={handleShareCard}
                  >
                    <Share2 size={13} style={{ color: 'var(--color-text-muted)' }} />
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* L1 inline 接受（Task 4）：进度浮条 + 接受浮层——仅存在 inlineSession 时渲染 */}
      {inlineSession && (
        <InlineAcceptBar
          session={inlineSession}
          onAcceptAll={() => {
            setActiveRange(null)
            setPopoverPos(null)
            acceptSubsInOrder(inlineSession.hunks.flatMap(h => h.sub))
          }}
          onRejectAll={() => {
            setActiveRange(null)
            setPopoverPos(null)
            rejectSubs(inlineSession.hunks.flatMap(h => h.sub))
          }}
          onFinish={finishSession}
          onClose={() => void closeSession()}
        />
      )}
      {inlineSession && activeRange && popoverPos && activeSubId && popoverHunk && (
        <InlineAcceptPopover
          key={`${activeRange.hunkIdx}:${activeRange.subIdx}`}
          session={inlineSession}
          hunkIdx={activeRange.hunkIdx}
          activeSubId={activeSubId}
          position={popoverPos}
          onAcceptSelected={handlePopoverAcceptSelected}
          onAcceptWhole={handlePopoverAcceptWhole}
          onReject={handlePopoverReject}
          onClose={handlePopoverClose}
          onRestoreSub={handlePopoverRestoreSub}
        />
      )}
    </div>
  )
}
