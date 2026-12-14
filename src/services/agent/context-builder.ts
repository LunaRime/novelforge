import { captureAgentProject, getAgentRuntimePorts, scopedAgentInvoke, type AgentRuntimePorts } from './runtime-ports'
/**
 * Agent 智能上下文构建器
 *
 * 采用三级注入策略 + Token 预算管理：
 * - L0 始终注入（~800 token 预算）：项目名称/类型/进度/一句话大纲
 * - L1 编辑器感知（~600 token 预算）：当前打开的 Tab 信息
 * - L2 按需获取：通过 Tool 调用获取详细数据
 *
 * 系统提示词上限：非常驻部分 ~7500 tokens（P0-3 重估：工具段改为随工具数伸缩，
 * 上限 1200 → 4000；见 SYSTEM_PROMPT_BUDGET_TOKENS 注释）+ 常驻记忆段按其自身硬上限另计
 * （C 档第一轮，见 assembleFinalPrompt 注释）。
 */

import type { AgentConversation, AgentMode } from '../../shared/agent-conversation'
import { t, getCurrentLocale, localeVariants, type TextKey } from '../../shared/locale'
import { appendOutputLanguage } from '../prompt-templates'
import { ipc } from '../ipc-client'
import { parseMemoryFile } from '../memory/memory-codec'
import type { MemoryFileMeta } from '../memory/memory-codec'
import { normalizeLoadMode } from '../../shared/memory-types'
import {
  buildManualMentionSection, buildMemoryCatalog, buildResidentSection, matchMentionedManuals, residentEntries,
  buildAutoRecallSection, matchAutoRecallManuals,
  MANUAL_MENTION_BUDGET_TOKENS, RESIDENT_MEMORY_BUDGET_TOKENS, RESIDENT_MEMORY_WARN_TOKENS, AUTO_RECALL_BUDGET_TOKENS,
  type MemoryLayerEntry,
} from './memory-layers'
import { buildTaskAnchor } from './task-anchor'
import { skillRegistry, sortSkillsBySource } from './skill-registry'
import type { ContextSegment } from './context-usage'
import { estimateTokens, truncateToTokenBudget } from './token-budget'

/**
 * 系统提示词**非常驻部分**总上限。
 *
 * P0-3 重估（2026-10-15）：原值 4700 = 身份/L0/L1/Tool + 名字目录 ≤800 + M1 300 的合账，
 * 其中 Tool 段是固定 1200。工具段改为随工具数伸缩（封顶 4000）后，按同一合账重估：
 * ≈ 400 + 800 + 600 + **4000** + 技能目录 400 + 名字目录 800 + M1 300 = 7300，取整 7500（含分隔符余量）。
 * C 档第一轮起常驻记忆段另计（最终上限 = 本值 + 常驻段实际 tokens）——常驻有自身硬上限
 * （RESIDENT_MEMORY_BUDGET_TOKENS），若并入本值会让它一超 ~1300 tokens 就在降级链里被整段丢弃。
 */
export const SYSTEM_PROMPT_BUDGET_TOKENS = 7500

/**
 * 工具段预算公式（P0-3）：与**工具数**挂钩，替代固定 1200。
 *
 * 实测（2026-10-14，tiktoken/cl100k）：26 个内置工具的完整契约 3612 tokens（约 139/工具）；
 * 固定 1200 时约 1/3 契约可读、后面的工具只剩「名字 + 签名」——语义、参数含义、使用时机缺失。
 * 公式取保守上界：900 + 150 × N，封顶 4000（26 工具 → 3612 ≤ 4000，契约完整可读；
 * 工具继续增长至 ~29 个时会重新触发截断，由 context-builder.test 的护栏用例报红提醒重估）。
 */
export const TOOL_PROMPT_BASE_TOKENS = 900
export const TOOL_PROMPT_PER_TOOL_TOKENS = 150
export const TOOL_PROMPT_MAX_TOKENS = 4000
export function computeToolPromptBudget(toolCount: number, maxTokens: number = TOOL_PROMPT_MAX_TOKENS): number {
  return Math.min(
    TOOL_PROMPT_BASE_TOKENS + TOOL_PROMPT_PER_TOOL_TOKENS * Math.max(0, toolCount),
    maxTokens,
  )
}

/** L1 编辑器段预算（缺省 600；W1 批 2：弱档降到 300 —— 小窗口模型塞满编辑器状态是干扰） */
export const L1_EDITOR_BUDGET_TOKENS = 600

/**
 * W1（批 2）按档位的段预算覆盖：由 `context-policy` 提供，缺省 = 引入前的全局常量。
 * 调用方（agent-store / 面板）只传数字，context-builder 不认识"档位"概念——避免策略与装配耦合。
 */
export interface ContextBudgets {
  parallel?: number
  toolBudgetTokens?: number
  m1BudgetTokens?: number
  l1BudgetTokens?: number
  /**
   * W3 自动召回：本轮消息未写 `@`、但命中了某条 manual 记忆的名字/摘要 → 自动取回正文（≤400 tokens）。
   * 默认关闭（**只在弱档开**：强模型会自己 `read_memory`，自动注入反而挤占它的上下文预算）。
   */
  autoRecall?: boolean
}

// ===== 上下文构建 =====

/**
 * 构建 Agent 系统提示词（含上下文和 Tool 描述）
 *
 * 所有部分都受 Token 预算约束。
 */
/**
 * 构建 Agent 系统提示词分段：
 * - base：身份 + L0 + L1 + Tool（稳定内容前置，缓存友好段）
 * - memory：M1 会话摘要（自动生成标注节，预算 300 tokens）+ 可扩展 M2 作品记忆（P1）
 * 语言指令由 buildAgentSystemPrompt 统一追加（保持最末尾，#30）
 */
/** 技能目录段预算（独立于工具提示词 —— 它很小，且是模型发现技能的唯一途径） */
const SKILL_CATALOG_BUDGET_TOKENS = 400
/** 目录单行的字符上限：导入技能的 description 可能是整段话，截断以免独占整段预算 */
const SKILL_LINE_MAX_CHARS = 120

/**
 * 技能目录段：每技能一行（名字 + 一句话描述），超预算按行截断并提示剩余数量。
 * `userInvocable` 不参与过滤 —— 该字段只约束 `/命令`，不约束模型。
 */
function buildSkillCatalogSnippet(entries: ReturnType<typeof skillRegistry.listAll>): string {
  const skills = sortSkillsBySource(entries)
  if (skills.length === 0) return ''
  const header = t('agent.skillCatalogHeader')
  const lines: string[] = []
  let used = estimateTokens(header)
  let omitted = 0
  for (const skill of skills) {
    const raw = `- ${skill.metadata.displayName ?? skill.metadata.name}（${skill.metadata.name}）：${skill.metadata.description}`
    // 单行过长（导入技能的 description 常是整段话）→ 截断该行；**跳过而不是中断**，
    // 否则它一条就能吃光预算、让排在后面的正常技能全部消失（评审 I2）
    const line = raw.length > SKILL_LINE_MAX_CHARS ? `${raw.slice(0, SKILL_LINE_MAX_CHARS)}…` : raw
    const cost = estimateTokens(line)
    if (used + cost > SKILL_CATALOG_BUDGET_TOKENS) {
      omitted++
      continue
    }
    lines.push(line)
    used += cost
  }
  // 保底：预算极紧时至少显示一行（模型至少要能发现"有技能可用"）
  if (lines.length === 0 && skills.length > 0) {
    const first = skills[0]
    lines.push(`- ${first.metadata.displayName ?? first.metadata.name}（${first.metadata.name}）`)
    omitted = skills.length - 1
  }
  const suffix = omitted > 0 ? `\n${t('agent.skillCatalogOmitted').replace('{n}', String(omitted))}` : ''
  return `${header}\n${lines.join('\n')}${suffix}`
}

// ===== P1-1：会话摘要注入端按分节裁剪 =====

/** 会话摘要注入预算（tokens）——比摘要生成端的 250 上限留出余量 */
export const SESSION_SUMMARY_BUDGET_TOKENS = 300

/** 分节保留优先级（高保低裁）：「未完成任务 / 已确认决策」对下一轮最有用，细节分节可砍 */
const SUMMARY_SECTION_PRIORITY: Record<string, number> = {
  'ccr.receiptsHeader': 4,              // 回执段恒保留（B5 防重放核心）
  'ccr.summarySectionTasks': 3,
  'ccr.summarySectionDecisions': 3,
  'ccr.summarySectionFacts': 2,
  'ccr.summarySectionInstructions': 1,
}

// 跨语言标题匹配（用户切语言后旧摘要仍是旧语言标题）复用共享工具 localeVariants（locale.ts）——
// 抽出的动机：CompressedBatchCard 的回执拆段此前只按**当前** locale 匹配，切语言即静默失效（评审）。


interface SummaryBlock { text: string; priority: number }

/**
 * 把摘要拆成「回执 + 各分节」块（按多语言标题行识别）。
 * 未识别出任何**内容分节**（只有回执头 / 旧格式自由文本）→ 返回 null，由调用方回落保头截断。
 */
function splitSummaryBlocks(summary: string): SummaryBlock[] | null {
  const marks: Array<{ index: number; header: string; priority: number }> = []
  for (const [key, priority] of Object.entries(SUMMARY_SECTION_PRIORITY)) {
    for (const header of localeVariants(key as TextKey)) {
      let idx = summary.indexOf(header)
      while (idx >= 0) {
        // 行首校验（允许文首）：避免正文里恰好引用到同名字符串造成误切
        if (idx === 0 || summary[idx - 1] === '\n') marks.push({ index: idx, header, priority })
        idx = summary.indexOf(header, idx + 1)
      }
    }
  }
  if (!marks.some(m => m.priority < 4)) return null
  marks.sort((a, b) => a.index - b.index || b.header.length - a.header.length)
  // 去重叠：同位置保留更长标题；被前一个标题区间覆盖的后续标记跳过
  const picked: typeof marks = []
  for (const m of marks) {
    const prev = picked[picked.length - 1]
    if (prev && m.index < prev.index + prev.header.length) continue
    picked.push(m)
  }
  const blocks: SummaryBlock[] = []
  if (picked[0].index > 0) {
    const preamble = summary.slice(0, picked[0].index).trim()
    if (preamble) blocks.push({ text: preamble, priority: 3 }) // 无标题前言（自由文本）按任务级保留
  }
  for (let i = 0; i < picked.length; i++) {
    const end = i + 1 < picked.length ? picked[i + 1].index : summary.length
    blocks.push({ text: summary.slice(picked[i].index, end).trim(), priority: picked[i].priority })
  }
  return blocks
}

/**
 * 会话摘要注入端裁剪（P1-1）：保住「未完成任务 + 已确认决策」与回执段，
 * 细节分节（关键事实 / 用户指令）超预算时被砍；被砍则追加「（部分分节已省略）」提示，
 * 避免模型以为摘要完整。旧格式摘要（无分节标题）回落 truncateToTokenBudget 保头截断。
 */
export function trimSessionSummary(summary: string, budget = SESSION_SUMMARY_BUDGET_TOKENS): string {
  if (estimateTokens(summary) <= budget) return summary
  const blocks = splitSummaryBlocks(summary)
  if (!blocks) return truncateToTokenBudget(summary, budget)

  const marker = t('ccr.summaryPartial')
  const markerTokens = estimateTokens(`\n${marker}`)
  // 贪心选取：优先级降序、同级按原文序；装不下的块跳过（不阻断后续更小块的装入）
  const order = blocks.map((b, i) => ({ i, priority: b.priority }))
    .sort((a, b) => b.priority - a.priority || a.i - b.i)
  const kept = new Set<number>()
  let used = 0
  for (const { i } of order) {
    const cost = estimateTokens(blocks[i].text) + 2 // 分隔符余量
    if (used + cost > budget - markerTokens) continue
    kept.add(i)
    used += cost
  }
  const dropped = blocks.length - kept.size
  let assembled = blocks.filter((_, i) => kept.has(i)).map(b => b.text).join('\n\n')
  // 极端情形（单块即超预算）：在预算内硬截断，仍保留省略标记
  if (estimateTokens(assembled) > budget - markerTokens) {
    assembled = truncateToTokenBudget(assembled, Math.max(1, budget - markerTokens))
  }
  return dropped > 0 ? `${assembled}\n${marker}` : assembled
}

export function buildAgentSystemSegments(
  mode: AgentMode,
  budgets?: ContextBudgets,
  instance?: AgentRuntimePorts,
): { base: string; memory: string; segments: ContextSegment[] } {
  const runtime = instance ?? getAgentRuntimePorts()
  const sections: string[] = []
  // B 档第二轮 B6：逐段明细（tokens + 字符数 + 来源 + 截断标记），供 context 明细面板展示
  const segments: ContextSegment[] = []
  const push = (key: string, text: string | null | undefined, source?: string, truncated?: boolean): void => {
    if (!text) return
    sections.push(text)
    segments.push({ key, tokens: estimateTokens(text), chars: text.length, source, truncated })
  }

  // 1. Agent 身份与行为指导 (~400 tokens)
  push('identity', buildIdentityPrompt(mode))

  // 2. L0 — 始终注入的项目上下文 (~800 tokens 预算)
  push('l0', buildL0ProjectContext(runtime), t('context.segSourceL0'))

  // 3. L1 — 编辑器感知上下文（缺省 600 tokens 预算；弱档由 W1 策略降到 300）
  push('l1', buildL1EditorContext(runtime, budgets?.l1BudgetTokens), t('context.segSourceL1'))

  // 4. Tool 系统提示词（P0-3：预算随工具数伸缩；W1：上限由档位给 —— 强档 6000 让长窗口模型读全契约）
  const toolPrompt = runtime.tools.generateToolPrompt(undefined, budgets?.parallel)
  if (toolPrompt) {
    const toolCount = runtime.tools.listAll().length
    const toolBudget = computeToolPromptBudget(toolCount, budgets?.toolBudgetTokens)
    const truncated = truncateToTokenBudget(toolPrompt, toolBudget)
    const isTruncated = truncated.length < toolPrompt.length
    push(
      'tools',
      isTruncated
        // 截断通知带**签名**（`name(p1?, p2?)`）而不只是名字：仅列名字等于让被截断的工具
        // **无法被调用**（模型知道有 read_memory，却不知道参数叫 name/keyword/type）。
        // 签名全长 ~240 tokens（P0-3 后仅 29+ 工具时才会走到这里），换来全部工具可调用。
        ? `${truncated}\n\n${t('engine.toolTruncatedNotice').replace('{tools}', runtime.tools.listAll().map(tool => {
          const required = tool.inputSchema.required ?? []
          const params = Object.keys(tool.inputSchema.properties)
            .map(p => (required.includes(p) ? p : `${p}?`))
          return params.length > 0 ? `${tool.name}(${params.join(', ')})` : tool.name
        }).join('、'))}`
        : truncated,
      t('context.segSourceTools').replace('{n}', String(toolCount)),
      isTruncated,
    )
  }

  // 5. 技能目录（B 档第一轮）：独立成段、独立预算 —— 模型发现技能的**唯一途径**。
  //    此前技能以 `skill__<name>` 工具形式排在工具清单末尾，而工具提示词有固定截断
  //    → 先被砍掉的正是技能，模型只能看到一份名字清单。目录只放名字与一句话描述，
  //    全文由 skill 元工具按名加载（懒加载）。
  const skills = runtime.skills?.listAll() ?? []
  push('skill-catalog', buildSkillCatalogSnippet(skills), t('context.segSourceSkills').replace('{n}', String(skills.length)))

  const base = sections.join('\n\n---\n\n')

  // ===== M1 会话摘要节（CCR 滚动摘要，自动生成非用户输入；M2 作品记忆 P1 追加于此） =====
  const memory = buildRollingSummarySection(runtime.conversation.active(), budgets?.m1BudgetTokens)
  if (memory) {
    segments.push({
      key: 'memory-m1',
      tokens: estimateTokens(memory),
      chars: memory.length,
      source: t('context.segSourceM1'),
    })
  }
  return { base, memory, segments }
}

/** 按发送预算格式化当前摘要，自动压缩完成后可替换 M1 而无需重新读取项目上下文。 */
export function buildRollingSummarySection(
  conversation: Pick<AgentConversation, 'rollingSummary' | 'rollingSummaryInvalidated'> | null,
  budget = SESSION_SUMMARY_BUDGET_TOKENS,
): string {
  if (!conversation?.rollingSummary || conversation.rollingSummaryInvalidated) return ''
  return `${t('ccr.conversationSummaryHeader')}\n${t('ccr.autoGeneratedNotice')}\n\n${trimSessionSummary(conversation.rollingSummary, budget)}`
}

/** 兼容入口（M1 only，同步）：base + memory + 语言指令（语言指令保持最末尾，优先于一切） */
export function buildAgentSystemPrompt(mode: AgentMode): string {
  const segments = buildAgentSystemSegments(mode)
  return assembleFinalPrompt({ base: segments.base, memoryM1: segments.memory, memoryM2: '' })
}

/**
 * 最终拼装（同步/异步共用）：base + M2 + M1 + 语言指令（语言指令保持最末尾）。
 * 段序：base → M2 作品记忆 → M1 会话摘要（M2 比 M1 稳定，前缀缓存友好，设计 §3）；
 * 超限降级顺序 M1 → M2 → L1 → Tool（设计 §4.3，reviewer F1：此前 3800 上限把 M1+M2 整段一起丢）。
 * 导出供单测直接验证降级顺序（合成超限输入）。
 */
export function assembleFinalPrompt(segments: {
  base: string
  memoryM1: string
  memoryM2: string
  memoryResident?: string
  memoryManual?: string
  /**
   * S2/W2 任务锚点（≤120 tokens，system 尾部、语言指令之前）。
   * 与常驻/manual 不同，它**计入** SYSTEM_PROMPT_BUDGET_TOKENS（体量小、且是每轮必需的提醒），
   * 但不参与降级链的丢弃顺序（链只丢 M1/M2、裁 L1/Tool）。
   */
  taskAnchor?: string
  /**
   * W3 自动召回段（弱档）：与 manual 同口径——**独立预算**（自身 400 上限），不进降级链丢弃顺序。
   */
  autoRecall?: string
}): string {
  const join = (xs: Array<string | undefined>) => xs.filter((x): x is string => Boolean(x)).join('\n\n---\n\n')
  // 索引：0=base，1=memoryResident，2=M2，3=M1，4=memoryManual，5=autoRecall，6=taskAnchor
  // （manual / 召回 / 锚点放最末：都是**本轮**才有的易变内容，放末尾可最大化稳定前缀的缓存命中；
  //   **锚点在最末** = 最贴近"当前轮"，对弱模型的提醒效果最强）
  const resident = segments.memoryResident ?? ''
  const manual = segments.memoryManual ?? ''
  const autoRecall = segments.autoRecall ?? ''
  const parts: Array<string | undefined> = [
    segments.base, resident, segments.memoryM2, segments.memoryM1, manual, autoRecall, segments.taskAnchor,
  ]
  const full = join(parts)
  // C 档第一轮修正 1（+ 评审 I1）：常驻段与 manual 段各有**独立预算**（各自的硬上限，
  // 超限整段丢弃而非截断）。若把它们算进 SYSTEM_PROMPT_BUDGET_TOKENS，常驻一超 ~1300 tokens 就会在降级链里被整段
  // 丢掉——硬上限永远够不到，用户设了常驻/明确 @ 了文件却什么都看不到且无提示。
  // 故最终上限 = SYSTEM_PROMPT_BUDGET_TOKENS + 常驻实际 tokens + manual 实际 tokens。
  const budget = SYSTEM_PROMPT_BUDGET_TOKENS + estimateTokens(resident) + estimateTokens(manual) + estimateTokens(autoRecall)

  if (estimateTokens(full) <= budget) {
    return appendOutputLanguage(full, getCurrentLocale())
  }

  console.warn(`[ContextBuilder] 系统提示词过大 (${estimateTokens(full)} tokens)，按 M1 → M2 → L1 → Tool 顺序降级`)
  // 语言指令后缀（#30：必须保持最末尾；各步预算预留其 token 数）
  const langSuffix = appendOutputLanguage('', getCurrentLocale())
  const langTokens = estimateTokens(langSuffix)
  // 1. 先丢 M1 会话摘要段（压缩滚动摘要，非创作必需）
  parts[3] = undefined
  // 2. 仍超限丢 M2 作品记忆段（名字目录；常驻段 parts[1] / manual 段 parts[4] 不参与降级）
  if (estimateTokens(join(parts)) > budget) {
    if (parts[2]) console.warn('[ContextBuilder] 降级：名字目录段（memory-catalog）被丢弃')
    parts[2] = undefined
  }
  // 3. base 拆回节数组（拼接分隔符 '\n\n---\n\n'），按标题定位裁剪 L1
  const baseSections = (parts[0] ?? '').split('\n\n---\n\n')
  const l1Index = baseSections.findIndex(s => s.startsWith(t('engine.contextEditorHeader')))
  if (l1Index >= 0) {
    baseSections[l1Index] = `${t('engine.contextEditorHeader')}\n${t('engine.contextEditorOmitted')}`
  }
  // 4. 仍超限则裁剪 Tool 至剩余预算（剩余 = 上限 − 语言指令 − 其他节 − 截断提示），保证最终 ≤ 上限
  const marker = `\n\n…${t('engine.toolListTruncated')}`
  const markerTokens = estimateTokens(marker)
  const toolIndex = baseSections.findIndex(s => s.startsWith(t('engine.toolSystemTitle')))
  let toolMarked = false
  if (toolIndex >= 0) {
    const othersTokens = estimateTokens(baseSections.filter((_, i) => i !== toolIndex).join('\n\n---\n\n'))
    const memoryTokens = estimateTokens(join(parts.slice(1)))
    const toolBudget = budget - langTokens - othersTokens - memoryTokens - markerTokens
    if (toolBudget > 0 && estimateTokens(baseSections[toolIndex]) > toolBudget) {
      baseSections[toolIndex] = truncateToTokenBudget(baseSections[toolIndex], toolBudget) + marker
      toolMarked = true
    }
  }
  // 5. 兜底硬截断（各节独立预算下理论不可达）：主体按预算截断，语言指令保持最末尾（#30）。
  //    预算预留截断提示 token——tokenizer 分段拼接非可加，硬截断可能切掉尾部提示，补回保持语义不变量
  const main = join([baseSections.join('\n\n---\n\n'), parts[1], parts[2], parts[3], parts[4], parts[5], parts[6]])
  const mainBudget = budget - langTokens - (toolMarked ? markerTokens : 0)
  if (estimateTokens(main) > mainBudget) {
    const cut = truncateToTokenBudget(main, mainBudget)
    const suffix = (toolMarked && !cut.includes(marker) ? marker : '') + langSuffix
    return cut + suffix
  }
  return appendOutputLanguage(main, getCurrentLocale())
}

/** 异步装配结果（C 档第一轮）：常驻段独立成段，明细段供 context 面板，M1/M2 保持既有降级语义 */
export interface AgentSystemSegmentsAsync {
  base: string
  /** 常驻记忆段（全文，独立预算，不进 SYSTEM_PROMPT_BUDGET_TOKENS 降级链） */
  memoryResident: string
  /** 本轮 @ 显式引用的 manual 正文段（独立预算，不进 SYSTEM_PROMPT_BUDGET_TOKENS 降级链） */
  memoryManual: string
  /** 名字目录 + 本轮显式引用的 manual 正文 */
  memoryM2: string
  memoryM1: string
  /** W3：自动召回段（弱档且命中时非空；独立预算，同 manual 口径） */
  autoRecall: string
  /** S2/W2：本轮任务锚点（无诉求/命令轮为空串；仅真实发送路径会构建——面板预览无用户消息故为空） */
  taskAnchor: string
  segments: ContextSegment[]
}

/**
 * 记忆分层装配（父 / 子 agent 共用，C 档第二轮抽取）：
 * 常驻段（全文，独立预算）+ 名字目录段（三级降级）+ 本轮 manual 正文（独立预算）。
 * 返回的三段文本各自可独立拼装（父按 `injectedHeader + 目录 + manual` 拼 M2；子 agent 只取前两段）。
 * 记忆读盘失败降级：返回全空，不抛（调用方照常继续）。
 */
export async function collectMemoryLayers(userMessage: string, opts?: { autoRecall?: boolean }, invoke: typeof ipc.invoke = ipc.invoke): Promise<{
  resident: string
  catalog: string
  manual: string
  /** W3：自动召回段（仅 opts.autoRecall 时可能非空） */
  autoRecall: string
  segments: ContextSegment[]
}> {
  const segments: ContextSegment[] = []
  let residentText = ''
  let catalogText = ''
  let manualText = ''
  let autoRecallText = ''
  try {
    const list = (await invoke('memory:list')) as MemoryFileMeta[]
    // stale 先行过滤（与既有口径一致）；F9 白名单保留——但**用户显式声明 resident 时尊重其选择**
    const entries: MemoryLayerEntry[] = list
      .filter(f => !f.stale)
      .filter(f => f.kind !== 'unknown' || normalizeLoadMode(f.loadMode) === 'resident')
      .map(f => ({
        file: f.file, kind: f.kind, loadMode: normalizeLoadMode(f.loadMode), brief: f.brief ?? '', range: f.range,
      }))

    // ===== 段 1：常驻记忆（全文，独立预算）=====
    const residents = residentEntries(entries)
    if (residents.length > 0) {
      const contents: Array<{ file: string; body: string }> = []
      for (const e of residents) {
        const raw = await invoke('memory:read', e.file) as string | null
        if (!raw) continue // 读失败/已被删除：跳过该条，不阻断其余条目
        contents.push({ file: e.file, body: (parseMemoryFile(raw) ?? { body: raw }).body })
      }
      const built = buildResidentSection(contents)
      const files = contents.map(c => c.file).join(', ')
      if (built.overCap) {
        console.warn(`[ContextBuilder] 常驻记忆 ${built.tokens} tokens 超过上限 ${RESIDENT_MEMORY_BUDGET_TOKENS}，本轮未注入`)
        segments.push({
          key: 'memory-resident', tokens: 0, chars: 0,
          warning: t('memory.residentOverCap')
            .replace('{tokens}', String(built.tokens))
            .replace('{cap}', String(RESIDENT_MEMORY_BUDGET_TOKENS)),
        })
      } else if (built.text) {
        residentText = built.text
        segments.push({
          key: 'memory-resident', tokens: built.tokens, chars: built.text.length,
          source: t('context.segSourceResident').replace('{files}', files),
          warning: built.tokens > RESIDENT_MEMORY_WARN_TOKENS
            ? t('memory.residentNearLimit')
              .replace('{tokens}', String(built.tokens))
              .replace('{cap}', String(RESIDENT_MEMORY_BUDGET_TOKENS))
            : undefined,
        })
      }
    }

    // ===== 段 2：名字目录（三级降级）+ 本轮 @ 提及的 manual 正文 =====
    const catalog = buildMemoryCatalog(entries)
    if (catalog.text) {
      catalogText = catalog.text
      segments.push({
        key: 'memory-catalog', tokens: estimateTokens(catalog.text), chars: catalog.text.length,
        // 评审 Minor 7：如实报数——被挤出时给「已列/总数」，不拿总数冒充已列数
        source: t('context.segSourceCatalog').replace('{n}', catalog.omitted > 0
          ? `${catalog.listed}/${catalog.listed + catalog.omitted}`
          : String(catalog.listed)),
      })
    }
    const bodies: Array<{ file: string; body: string }> = []
    const mentionedFiles = matchMentionedManuals(userMessage, entries)
    for (const file of mentionedFiles) {
      const raw = await invoke('memory:read', file) as string | null
      if (!raw) continue
      bodies.push({ file, body: (parseMemoryFile(raw) ?? { body: raw }).body })
    }
    if (bodies.length > 0) {
      // 评审 I1：manual 正文有**独立预算**（同常驻段口径）——否则长书里 @ 两个大文件就能
      // 把 M2 顶过 SYSTEM_PROMPT_BUDGET_TOKENS，降级链会把「本轮显式引用的正文 + 名字目录」整段丢掉且无留痕
      const manual = buildManualMentionSection(bodies)
      const files = bodies.map(b => b.file).join(', ')
      if (manual.overCap) {
        console.warn(`[ContextBuilder] 本轮 @ 引用的记忆 ${manual.tokens} tokens 超过上限 ${MANUAL_MENTION_BUDGET_TOKENS}，正文未注入`)
        segments.push({
          key: 'memory-manual', tokens: 0, chars: 0,
          source: files,
          warning: t('memory.manualOverCap')
            .replace('{tokens}', String(manual.tokens))
            .replace('{cap}', String(MANUAL_MENTION_BUDGET_TOKENS)),
        })
      } else {
        manualText = manual.text
        // source 用文件名（明细面板悬停可查"这段来自哪"）；段标签由 context.seg.memory-manual 提供
        segments.push({
          key: 'memory-manual', tokens: manual.tokens, chars: manual.text.length, source: files,
        })
      }
    }

    // ===== 段 3（W3）：自动召回——用户没写 @，但消息确实在说某条 manual 记忆 =====
    // 只在显式引用缺席时兜底（显式优先）；命中判定零额外 IPC（只用 memory:list 的 file/brief），
    // 命中后才读盘，且最多 2 条 / 400 tokens（宁少勿滥）。
    if (opts?.autoRecall) {
      const explicit = new Set(mentionedFiles)
      const autoFiles = matchAutoRecallManuals(userMessage, entries).filter(f => !explicit.has(f))
      const autoBodies: Array<{ file: string; body: string }> = []
      for (const file of autoFiles) {
        const raw = await invoke('memory:read', file) as string | null
        if (!raw) continue
        autoBodies.push({ file, body: (parseMemoryFile(raw) ?? { body: raw }).body })
      }
      if (autoBodies.length > 0) {
        const recalled = buildAutoRecallSection(autoBodies)
        const files = autoBodies.map(b => b.file).join(', ')
        if (recalled.overCap) {
          console.warn(`[ContextBuilder] 自动召回的记忆 ${recalled.tokens} tokens 超过上限 ${AUTO_RECALL_BUDGET_TOKENS}，正文未注入`)
          segments.push({
            key: 'memory-auto-recall', tokens: 0, chars: 0, source: files,
            warning: t('memory.autoRecallOverCap')
              .replace('{tokens}', String(recalled.tokens))
              .replace('{cap}', String(AUTO_RECALL_BUDGET_TOKENS)),
          })
        } else {
          autoRecallText = recalled.text
          segments.push({
            key: 'memory-auto-recall', tokens: recalled.tokens, chars: recalled.text.length, source: files,
          })
        }
      }
    }
  } catch {
    // 记忆读盘失败降级：各段全空
  }
  return { resident: residentText, catalog: catalogText, manual: manualText, autoRecall: autoRecallText, segments }
}

/**
 * 异步版：base + M1（同步段）+ 记忆分层两段（常驻 / 目录）。
 * `userMessage` 用于 manual 的**硬门控**判定（@文件名）——只影响本轮 system 段，
 * 不进会话历史，故后续轮次不会继承（每次 sendMessage 都重新装配）。
 * 记忆读盘失败降级：base + M1 照常，不阻断对话。
 */
export async function buildAgentSystemSegmentsAsync(
  mode: AgentMode,
  userMessage = '',
  budgets?: ContextBudgets,
  instance?: AgentRuntimePorts,
): Promise<AgentSystemSegmentsAsync> {
  const runtime = instance ?? getAgentRuntimePorts()
  const source = captureAgentProject(runtime)
  const { base, memory: m1, segments: baseSegments } = buildAgentSystemSegments(mode, budgets, runtime)
  const layers = await collectMemoryLayers(userMessage, { autoRecall: budgets?.autoRecall }, scopedAgentInvoke(runtime))
  if (!source.isCurrent()) throw new Error(t('error.requestCancelled'))
  // ⚠️ M2 只放**目录**：manual 正文已由 assembleFinalPrompt 作为独立 part（memoryManual）拼在末尾，
  //    再塞进 M2 就是同一段正文注入两次（每轮白烧 ~body tokens + 提前触发 M1→M2 降级链）
  const parts = [layers.catalog].filter(Boolean)
  const m2 = parts.length > 0 ? `${t('memory.injectedHeader')}\n\n${parts.join('\n\n')}` : ''
  // S2/W2 任务锚点：只依赖「本轮用户消息 + 最近回执」，每轮重建、不进历史、不参与压缩。
  // 上下文明细按无任务的本地预估组装，空用户输入不会注入任务锚点。
  const taskAnchor = buildTaskAnchor({
    userMessage,
    messages: runtime.conversation.active()?.messages ?? [],
  })
  const segments = [...baseSegments, ...layers.segments]
  if (taskAnchor) {
    segments.push({
      key: 'task-anchor',
      tokens: estimateTokens(taskAnchor),
      chars: taskAnchor.length,
      source: t('context.segSourceTaskAnchor'),
    })
  }
  return {
    base,
    memoryResident: layers.resident,
    memoryManual: layers.manual,
    memoryM2: m2,
    memoryM1: m1,
    autoRecall: layers.autoRecall,
    taskAnchor,
    segments,
  }
}

/** 异步版最终拼装：base + 常驻段 + M2 + M1 + manual 段 + 任务锚点 + 语言指令（语言指令保持最末尾） */
export async function buildAgentSystemPromptAsync(
  mode: AgentMode,
  userMessage = '',
  budgets?: ContextBudgets,
  runtime?: AgentRuntimePorts,
): Promise<string> {
  const s = await buildAgentSystemSegmentsAsync(mode, userMessage, budgets, runtime)
  return assembleFinalPrompt({
    base: s.base, memoryM1: s.memoryM1, memoryM2: s.memoryM2,
    memoryResident: s.memoryResident, memoryManual: s.memoryManual,
    taskAnchor: s.taskAnchor, autoRecall: s.autoRecall,
  })
}

// ===== 内部构建方法 =====

/** Agent 身份提示词 */
function buildIdentityPrompt(mode: AgentMode): string {
  const modeDesc = mode === 'max'
    ? t('engine.modeMax')
    : mode === 'deep'
      ? t('engine.modeDeep')
      : mode === 'reflective'
        ? t('engine.modeReflective')
        : mode === 'balanced'
          ? t('engine.modeBalanced')
          : mode === 'swift'
            ? t('engine.modeSwift')
            : t('engine.modeQuick')

  return `${t('engine.identityTitle')}

${t('engine.identityIntro')}

${modeDesc}

${t('engine.identityCapabilitiesHeader')}
${t('engine.identityCapabilityArchitecture')}
${t('engine.identityCapabilityTools')}
${t('engine.identityCapabilityWorkflows')}
${t('engine.identityCapabilityRag')}

${t('engine.identityRulesHeader')}
${t('engine.identityRuleLanguage')}
${t('engine.identityRuleProfessional')}
${t('engine.identityRuleUseTools')}
${t('engine.identityRuleExplainWriteOps')}
${t('engine.identityRuleMultiStep')}
${t('engine.identityRulePlan')}`
}

/**
 * L0 — 始终注入的项目上下文
 * Token 预算：~800 tokens
 * （C 档第二轮起 export：子 agent 的 scoped 提示词也要项目事实）
 */
export function buildL0ProjectContext(runtime = getAgentRuntimePorts()): string | null {
  const project = runtime.project.current()
  if (!project) return null

  // 旧项目数据库可能缺 novelConfig（类型上非可选），运行时兜底避免崩溃
  const cfg = project.novelConfig ?? {}
  const parts: string[] = [
    t('engine.contextProjectHeader'),
    t('engine.contextProjectName').replace('{name}', project.name),
  ]

  if (cfg.genre) {
    parts.push(`${t('engine.contextGenre').replace('{genre}', cfg.genre)}${cfg.subGenre ? ' · ' + cfg.subGenre : ''}`)
  }
  if (cfg.targetAudience) {
    parts.push(t('engine.contextTargetAudience').replace('{audience}', cfg.targetAudience))
  }
  if (cfg.totalChapters) {
    parts.push(t('engine.contextTotalChapters').replace('{n}', String(cfg.totalChapters)))
  }
  if (cfg.wordsPerChapter) {
    parts.push(t('engine.contextWordsPerChapter').replace('{n}', String(cfg.wordsPerChapter)))
  }
  if (cfg.narrativePOV) {
    const povMap: Record<string, string> = {
      'third_limited': t('engine.povThirdLimited'),
      'first_person': t('engine.povFirstPerson'),
      'third_omniscient': t('engine.povThirdOmniscient'),
      'multi_pov': t('engine.povMulti'),
    }
    parts.push(t('engine.contextPov').replace('{pov}', povMap[cfg.narrativePOV] ?? cfg.narrativePOV))
  }
  if (cfg.coreOutline) {
    // Token 感知截断（~80 tokens 预算）
    const { text, truncated } = applyTokenTruncation(cfg.coreOutline, 80)
    parts.push(`${t('engine.contextCoreOutline').replace('{text}', text)}${truncated ? t('engine.truncatedHint') : ''}`)
  }
  if (cfg.writingStyle) {
    // Token 感知截断（~40 tokens 预算）
    const { text, truncated } = applyTokenTruncation(cfg.writingStyle, 40)
    parts.push(`${t('engine.contextWritingStyle').replace('{text}', text)}${truncated ? t('engine.truncatedHint') : ''}`)
  }

  // 检查 L0 总预算
  const full = parts.join('\n')
  if (estimateTokens(full) > 800) {
    // 裁剪大纲和风格部分（⚠️ 低风险修复：追加截断提示——模型曾把截断后的配置当完整内容回答）
    const trimmed = truncateToTokenBudget(full, 800)
    return trimmed + t('engine.truncatedHint')
  }

  return full
}

/**
 * L1 — 编辑器感知上下文
 * Token 预算：缺省 ~600 tokens（`L1_EDITOR_BUDGET_TOKENS`）；W1 批 2 起由档位覆盖（弱档 300）
 */
function buildL1EditorContext(runtime: AgentRuntimePorts, budgetTokens: number = L1_EDITOR_BUDGET_TOKENS): string | null {
  const parts: string[] = []

  // 当前打开的编辑器 Tab
  const editorState = runtime.editor.snapshot()
  if (editorState.tabs.length > 0) {
    const activeTab = editorState.tabs.find(tab => tab.id === editorState.activeTabId)
    const tabSummaries = editorState.tabs.slice(0, 5).map(tab => {
      const active = tab.id === editorState.activeTabId ? t('engine.contextTabActive') : ''
      const dirty = tab.dirty ? t('engine.contextTabDirty') : ''
      // 必须给真实 filePath：否则模型只能看到 Tab 名，会猜出 chapter_01_xxx.txt 这类不存在的路径
      const pathHint = tab.filePath ? ` [${tab.filePath}]` : ''
      return `  - ${tab.name} (${tab.type})${pathHint}${active}${dirty}`
    }).join('\n')

    let tabSection = `${t('engine.contextEditorHeader')}\n${t('engine.contextEditorOpenFiles')}\n${tabSummaries}`
    if (editorState.tabs.length > 5) {
      tabSection += `\n  …${t('engine.contextTabsMore').replace('{n}', String(editorState.tabs.length))}`
    }
    parts.push(tabSection)

    // 如果当前活跃 Tab 有内容且不太长，注入内容摘要
    if (activeTab?.content && activeTab.content.length > 0) {
      // Token 感知截断（~120 tokens 预算）
      const { text, truncated } = applyTokenTruncation(activeTab.content, 120)
      const fileHeader = `${t('engine.contextActiveFileHeader')}\n${t('engine.contextActiveFileName').replace('{name}', activeTab.name)}`
      if (truncated) {
        parts.push(`${fileHeader}\n\`\`\`\n${text}\n${t('engine.contextActiveFileTruncated')}\n\`\`\``)
      } else {
        parts.push(`${fileHeader}\n\`\`\`\n${text}\n\`\`\``)
      }
    }
  }

  // 当前工作流状态
  const workflowState = runtime.workflows.snapshot()
  if (workflowState.hasActiveRun()) {
    const run = workflowState.currentRun
    if (run) {
      parts.push(`${t('engine.contextWorkflowHeader')}\n${t('engine.contextWorkflowRunning').replace('{title}', run.title).replace('{progress}', `${run.currentStepIndex + 1}/${run.steps.length}`)}`)
    }
  }

  if (parts.length === 0) return null

  const full = parts.join('\n\n')
  if (estimateTokens(full) > budgetTokens) {
    return truncateToTokenBudget(full, budgetTokens)
  }

  return full
}

// ===== Token 截断辅助 =====

/** Token 感知截断的结果 */
interface TruncationResult {
  text: string
  truncated: boolean
  tokensUsed: number
}

/**
 * 在预算内截断文本，返回截断结果。
 * 统一所有上下文构建中的截断逻辑。
 */
function applyTokenTruncation(text: string, maxTokens: number): TruncationResult {
  const tokens = estimateTokens(text)
  if (tokens <= maxTokens) {
    return { text, truncated: false, tokensUsed: tokens }
  }
  const truncated = truncateToTokenBudget(text, maxTokens)
  return {
    text: truncated,
    truncated: truncated.length < text.length,
    tokensUsed: estimateTokens(truncated),
  }
}
