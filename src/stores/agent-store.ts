import { create } from 'zustand'
import { getCurrentLocale, t } from '../shared/locale'
import { resolveLearningExperimentSettings } from '../shared/learning-experiments'
import { llmRequestError } from '../shared/llm-request-budget'
import { useLLMStore } from './llm-store'
import { useThinkingStore } from './thinking-store'
import { thinkingLevelSpec } from '../shared/thinking-level'
import { agentModeToTier } from '../services/llm/model-router'
import { assembleFinalPrompt, buildAgentSystemSegmentsAsync, buildRollingSummarySection } from '../services/agent/context-builder'
import { createTurn, requestedGoal, type TurnControl } from '../services/agent/turn'
import { runAgentLoop, type ToolCallInfo, type LLMMessage, type AgentEngineDeps } from '../services/agent/agent-engine'
import type { AgentProgress } from '../services/agent/progress-tracker'
import { clearReadState } from '../services/agent/tools/read-file.tool'
import { registerBuiltinTools } from '../services/agent/tools'
import { detectWritingIntent, type WritingIntent } from '../services/agent/writing-intent'
import { readWritingExperience } from '../services/agent/writing-experience'
import { buildRoleplaySystemPrompt } from '../services/roleplay-prompt'
import { useCharacterStore } from './character-store'
import { skillRegistry } from '../services/agent/skill-registry'
import { getAllSlashCommands, isContextCommand, isLedgerCommand, parseSlashCommand, parseMentions, mentionsToToolCalls, writingSlashCommands } from '../services/agent/intent-router'
import { toolRegistry } from '../services/agent/tool-registry'
import { captureAgentProject, getAgentRuntimePorts, type AgentRuntimePorts } from '../services/agent/runtime-ports'
import { evaluateApproval, loadApprovalRules, appendApprovalRule, ruleFromApproval, type ApprovalDecision } from '../services/agent/approval'
import type { ChatBranchSnapshot, RuntimeEvent } from '../core'
import type { ConversationPilotFork, ConversationPilotRead, ConversationPilotWrite } from '../shared/conversation-pilot'
import type { LLMImageInput, ModelProfile } from '../shared/ipc-channels'
import { LLMNativeInputError, providerRequestInput } from '../shared/llm-native-input'
import { estimateTokens, truncateToTokenBudget, initTokenEngine } from '../services/agent/token-budget'
import { retrieveContextForQuery, DEFAULT_RAG_CONFIG, getRAGSummary } from '../services/agent/rag-context-provider'
import { calculateCost } from '../services/llm/prompt-cache'
import { serializeArchive, parseArchive, selectCompressionBatch, prependCompactionReceipts, computeConversationDependencyHash, captureCompactionSource, legacyCompactionExperience, type CompressedBatch } from '../services/agent/archive-codec'
import { writeBatchOriginal, readBatchOriginal, readBatchOriginalForSummary, deleteBatchOriginal, deleteBatchOriginals, deleteAllOriginals, copyAllOriginals, updateLedgerOriginals } from '../services/agent/compaction-originals'
import { computePrefixFingerprint } from '../services/agent/prefix-accounting'
import {
  resetPrefixBaseline, peekPrefixChange, updatePrefixBaseline, getLastCachedTokens,
} from '../services/agent/prefix-baseline'
import { generateConversationSummary, type SummaryRequestMeasurement } from '../services/agent/ccr-summary'
import { assessCompressionOutput, type CompressionTrialRef } from '../services/agent/compression-strategy'
import {
  measuredCompressionOutput, prepareAutomaticExperiment, recordTrialObservation, runCompressionShadow, sameCompactionOriginal,
} from '../services/agent/compression-experiment-session'
import { collectBatchEntities, checkSummaryFidelity, shouldWarnFidelity, type FidelityEntityKind } from '../services/agent/ccr-fidelity'
import {
  readFixedCompressionRules, effectiveMinChangeTokens, composeLearningHints, defaultCompressionLearning,
  type CompressionLearningState,
} from '../services/agent/compression-learning'
import { ipc } from '../services/ipc-client'
import { renderLog } from '../services/render-logger'
import { useProjectStore } from './project-store'
import type { SubAgentSession, SubAgentTask } from '../services/agent/subagent/types'
import { MAX_SUB_SESSIONS, SUBAGENT_CONFIRM_TIMEOUT_MS } from '../services/agent/subagent/types'
import { computeSubAgentTaskRef, resolveSubAgentTools } from '../services/agent/subagent/taskref'
import { COMPACTION_HISTORY_MIN_TOKENS, DEFAULT_COMPACTION_PREFS, resolveCompactionPrefs, computeHistoryBudget, type CompactionPrefs } from '../services/agent/compaction-prefs'
import { resolveContextPolicyFor } from '../services/agent/context-policy'
import { formatSubAgentResult, formatSubAgentTranscript, runSubAgent } from '../services/agent/subagent/runner'
import { buildSubAgentPrompt } from '../services/agent/subagent/prompt'
import { stripDsmlMarkup } from '../services/agent/dsml-tool-calls'
import type { LLMGenerateFn } from '../services/agent/agent-engine'
import { isCompactCommand, planClosedCompactionRange, selectClosedCompactionBatch } from '../services/agent/compact-command'
import { createChatInputMeter, getChatInputLimits, needsAutomaticCompaction, planAutomaticCompaction } from '../services/agent/auto-compaction-budget'
import { isAgentResultReference } from '../shared/agent-result-reference'
import { createCompactionAnchor, prepareManualRestore, type ManualCompactionView } from '../services/agent/manual-compaction'
import { createManualCompactionSession } from '../services/agent/manual-compaction-session'
import { toast } from '../components/ui/Toast'

// ===== 类型定义 =====

import type { AgentMessage, RewoundBranch, SendObservation, AgentConversation } from '../shared/agent-conversation'
export type { AgentMode, AgentMessage, RewoundBranch, SendObservation, AgentConversation } from '../shared/agent-conversation'

type LedgerPending = {
  request: ConversationPilotWrite
  restored?: true
  afterSaved?: () => boolean
  retryIfCurrent?: () => boolean
  unknownReceipt?: boolean
}
type LedgerForkPending = { request: ConversationPilotFork; openIfCurrent: () => boolean }
const ledgerBlockText = { conflict: 'cmd.ledgerConflict', invalid: 'cmd.ledgerInvalid', uncertain: 'cmd.ledgerUncertain' } as const
type LedgerSession = {
  source?: ChatBranchSnapshot
  activationArchive?: string
  archive?: string | null
  originals?: string | null
  pending?: LedgerPending
  pendingFork?: LedgerForkPending
  blocked?: keyof typeof ledgerBlockText
}

// ===== Store 状态接口 =====

interface AgentState {
  /** 所有会话列表（最新的排在前面） */
  conversations: AgentConversation[]
  /** 当前活跃会话 ID */
  activeConversationId: string | null
  /** 账本会话即使暂时读不到水位，也不能走旧归档写入。 */
  ledgerSessions: ReadonlyMap<string, LedgerSession>
  ledgerActivationId: string | null
  /** 是否显示历史面板 */
  showHistory: boolean
  /** 是否显示记忆查看器（AgentHeader 记忆按钮 → AgentMemoryView，P3 Task 3） */
  memoryView: boolean
  /** 当前是否正在生成（用于 UI 状态） */
  generating: boolean
  /**
   * 本轮 Agent 的实时进度（阶段 + 工具轮次），由引擎 `onProgress` 写入。
   * 仅 UI 消费，**不参与会话落盘**（sendMessage 起始置 null、收尾置 null）。
   */
  agentProgress: AgentProgress | null
  /**
   * 运行中子 agent 的进度（taskId → 快照）。与 `subSessions` 分离是**刻意的**：
   * `subSessions` 整体 JSON 落盘/归档（`flush` 的 snapshot、`serializeArchive`），
   * 若把 progress 挂进 session 就会改动持久化格式——本档硬约束禁止。
   */
  subAgentProgress: Record<string, AgentProgress>
  /** 当前流式请求 ID（用于取消） */
  activeRequestId: string | null
  /** Runtime-only approval bound to the current tool call and source session. */
  pendingToolApproval: { conversationId: string; toolCall: ToolCallInfo; isCurrent: () => boolean } | null
  /** C 档第二轮：子 agent 的待审批写操作（非 null 时输入框上方渲染带来源标签的确认卡） */
  pendingSubAgentConfirmation: { sessionId: string; description: string; toolCall: ToolCallInfo } | null
  /** Tool 系统是否已初始化 */
  toolsInitialized: boolean
  /**
   * 各会话最近一次发送的实发观测（P0-1）：仅内存态、不进 archive；
   * 切换会话 / `/clear` / rewind / 恢复归档 / 移除压缩时清空（历史已变，读数即失效）。
   */
  sendObservations: Record<string, SendObservation>
  /** 上下文明细仅在打开它的项目会话和对话中生效。 */
  contextDetails: { projectSession: number; projectPath: string | undefined; conversationId: string | null } | null
  setContextDetailsOpen: (open: boolean) => void
  /**
   * S1：token 引擎是否**降级**（tiktoken 不可用 → CJK 启发式）。
   * 该模式下全部预算按保守口径判定（中文高估 ≈1.7× → 压缩更早触发），必须在面板可见，
   * 否则用户只会看到「压缩怎么这么频繁」而无从解释。启动后由 initializeTools 写入。
   */
  tokenEngineDegraded: boolean
  /** 手动压缩进度和候选仅用于当前会话面板。 */
  manualCompaction: ManualCompactionView | null
  requestManualCompaction: (args: string) => Promise<void>
  applyManualCompaction: () => Promise<void>
  cancelManualCompaction: () => void
  runQueuedCompaction: () => Promise<void>

  // ===== 计算属性（Getters） =====
  /** 获取当前活跃会话 */
  getActiveConversation: () => AgentConversation | null

  // ===== Actions =====
  /** 初始化 Tool 系统 */
  initializeTools: () => void
  /** 新建会话并激活 */
  createConversation: (opts?: { roleplayCharacter?: string; title?: string; projectPath?: string; projectName?: string }) => AgentConversation
  /** 重命名会话（空白标题忽略） */
  renameConversation: (id: string, title: string) => void
  /** 归档 / 取消归档（归档的默认不显示在历史列表） */
  archiveConversation: (id: string, archived: boolean) => void
  /** 置顶 / 取消置顶（同工作区内排最前） */
  pinConversation: (id: string, pinned: boolean) => void
  /** **整条会话**分叉：复制全部消息为新会话（区别于消息级的 forkConversation） */
  duplicateConversation: (id: string) => void
  /** 重命名**工作区**（只改该组会话的显示名，不动磁盘上的实际项目） */
  renameWorkspace: (projectPath: string, name: string) => void
  /** 删除**工作区**：删掉该分组下全部会话（含归档）。调用方必须先二次确认 */
  deleteWorkspace: (projectPath: string) => void
  /** 激活指定会话 */
  selectConversation: (id: string) => void
  /** 删除指定会话 */
  deleteConversation: (id: string) => void
  /** 清空所有会话 */
  clearAll: () => void
  /** 切换历史面板 */
  toggleHistory: () => void
  /** 设置历史面板可见性 */
  setShowHistory: (show: boolean) => void
  /** 切换记忆查看器（与历史面板互斥） */
  toggleMemoryView: () => void
  /** 设置记忆查看器可见性 */
  setMemoryView: (show: boolean) => void
  /** 设置当前会话使用的模型 */
  setModelId: (modelId: string | null) => void
  /** 发送消息（触发 Agent ReAct 循环） */
  sendMessage: (content: string, images?: LLMImageInput[], resume?: { messageId: string; extra: number }) => Promise<void>
  /** 意图预路由处理（内部）：强命中直接触发工作流并注入汇报消息；弱命中注入澄清；
   *  character 分支返回 { status: 'none', enhancedContent }（不 append 消息，由主流程在 userMsg
   *  构建时替换 content——P0-4）；未命中返回 { status: 'none' } */
  handleWritingIntent: (intent: WritingIntent, rawContent: string) => Promise<{ status: 'handled' | 'none'; enhancedContent?: string }>
  /** 取消当前生成 */
  cancelGeneration: () => Promise<void>
  /** C 档第二轮：派发子 agent（task 工具入口）——`ok=false` 表示未完成（工具侧据此报失败）；
   *  `artifacts` 供父消息展示子 agent 改过哪些文件（spec §3.6 的产物合并） */
  runSubAgentTask: (input: { description: string; prompt?: string; tools?: string[] }) => Promise<{
    text: string
    ok: boolean
    artifacts?: RuntimeEvent[]
  }>
  /** 取消某个子 agent（只中止它，不取消父） */
  cancelSubAgent: (sessionId: string) => void
  /** 子 agent 进度写入（仅 UI 消费；不参与落盘） */
  setSubAgentProgress: (taskId: string, progress: AgentProgress) => void
  /** 回放子会话转录（null = 未找到） */
  replaySubAgent: (sessionId: string) => string | null
  /** 可用子会话清单（错误文案里给出） */
  listSubAgents: () => string
  /** 子 agent 的写操作审批（A 档决策层 + 父方审批卡；超时/取消一律拒绝） */
  requestSubAgentConfirmation: (
    sessionId: string, description: string, toolCall: ToolCallInfo, signal?: AbortSignal, runtime?: AgentRuntimePorts,
  ) => Promise<boolean>
  /** 处理当前待审批卡（允许 / 拒绝；无卡时为 no-op） */
  resolveSubAgentConfirmation: (allow: boolean) => void
  /** 响应 Tool 确认（用于 ConfirmCard） */
  resolveToolConfirmation: (toolCallId: string, confirmed: boolean, alwaysAllow?: boolean) => void
  /** 启动恢复：扫描 ~/.novelforge/agent-archive 重建会话列表（loadSeq 防竞态） */
  restoreArchives: () => Promise<void>
  /** 从指定消息 fork 新会话：复制到起点（含）的历史（过滤 system），新会话立即可用（自动激活）；
   *  返回新会话 id；无活跃会话或 messageId 无效返回 null */
  forkFromMessage: (messageId: string, target?: AgentMessage) => string | null
  /** 回退到指定消息（截断到起点含，被截断消息入 rewound 归档可恢复）；
   *  返回是否成功；无活跃会话或 messageId 无效返回 false */
  rewindToMessage: (messageId: string, target?: AgentMessage) => boolean
  /** B7：把压缩产物标为失效（历史变更后调用 —— rewind / 恢复原文 / 编辑消息） */
  invalidateCompactions: (conversationId?: string) => void
  /** B3：按需读某批次的分卷原文（展开压缩卡片时调用） */
  loadBatchOriginal: (batch: number) => Promise<AgentMessage[] | null>
  /** B3：移除该压缩 —— 原文插回历史、批次移出 compressed、摘要重算 */
  removeCompaction: (batch: number) => Promise<void>
  /** P1-3：读分卷原文重生成该批摘要（移除压缩 / rewind 后摘要失效的修复路径）。
   *  以该批原文为**唯一输入**重建（剩余批次的迭代链已断）；成功后清除失效标记恢复 M1 注入。
   *  @returns 失败时返回**可直接展示的错误文案**（已 i18n），成功返回 null ——
   *  卡片据此给内联提示（此前失败只进 LogsView，按钮复位后用户看不到任何反馈） */
  regenerateBatchSummary: (batch: number) => Promise<string | null>
  /** 恢复第 entryIndex 个 rewind 归档：归档消息 append 回 messages（rewind 可逆）；
   *  返回是否成功；无归档或索引无效返回 false */
  restoreRewound: (entryIndex: number) => boolean
  /** 立即排队保存并返回本次写入回执，500ms 后补写最新状态。 */
  persistCurrent: (convId?: string) => Promise<boolean>
  /** 设置某条消息的反馈（满意/不满意）；再次传入相同值即取消该反馈 */
  setMessageFeedback: (messageId: string, feedback: 'up' | 'down', target?: AgentMessage) => void
  /** 线② 2b D5：工作流完成回执——往活跃会话追加一条 workflow_completed 产物消息（对话内卡片为主） */
  appendWorkflowCompletion: (runId: string, title: string, status: 'success' | 'failed') => void
}

// ===== 工具函数 =====

/** 生成唯一 ID */
const genId = () => crypto.randomUUID()

export function resolveChatModelId(
  conversation: Pick<AgentConversation, 'modelId'> | null, mode = thinkingLevelSpec(useThinkingStore.getState().level).agentMode,
): string | undefined {
  const llm = useLLMStore.getState()
  return conversation?.modelId ?? (llm.modelRoutes?.strategy === 'dynamic'
    ? llm.getModelForTier(agentModeToTier(mode)) : llm.defaultModelId) ?? undefined
}

/**
 * 子 agent 的生成函数（C 档第二轮）：走与父相同的流式通道，但**不写前缀记账** ——
 * 子 agent 的首轮前缀与父无关，混进父的 `lastPrefixText` 会污染父的缓存命中读数
 * （B 档第二轮的前缀记账是「按会话连续两轮」的语义）。
 */
const generateForSubAgent: LLMGenerateFn = async (messages, modelId, onChunk, onRequestId) => {
  const startTime = Date.now()
  let usage: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number } | undefined
  try {
    const text = await new Promise<string>((resolve, reject) => {
      useLLMStore.getState().generateStream(
        messages.map(m => ({ role: m.role, content: m.content })),
        {
          onChunk: (chunk) => onChunk?.(chunk),
          onDone: (fullText, u) => { usage = u; resolve(fullText) },
          onError: (error, code) => reject(llmRequestError(error, code)),
        },
        modelId,
        { priority: 11 }, // 子 agent 略低于父（12），高于批量任务
      ).then((requestId) => {
        // 回填 requestId：否则子 agent 飞行中的流式请求**任何 UI 动作都取消不了**
        // （取消只 abort signal，而引擎只在轮次之间查 abort；请求本身要 llm:cancel）
        onRequestId?.(requestId)
      }).catch((error) => reject(error))
    })
    void logSubAgentCall(modelId, startTime, usage, true, '')
    return text
  } catch (error) {
    void logSubAgentCall(modelId, startTime, undefined, false, String(error))
    throw error
  }
}

/** 子 agent 调用记账（purpose: 'subagent'，用量面板可见成本；不带前缀字段） */
async function logSubAgentCall(
  modelId: string,
  startTime: number,
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number } | undefined,
  success: boolean,
  errorMessage: string,
): Promise<void> {
  try {
    const model = useLLMStore.getState().models.find(m => m.id === modelId)
    const cost = usage && model
      ? calculateCost(model, usage.promptTokens, usage.completionTokens, (usage.cachedTokens ?? 0) > 0).totalCost
      : 0
    await ipc.invoke('db:log-llm-call', {
      model_id: modelId,
      model_name: model?.name ?? model?.modelName ?? '',
      purpose: 'subagent',
      prompt_tokens: usage?.promptTokens ?? 0,
      completion_tokens: usage?.completionTokens ?? 0,
      total_tokens: usage?.totalTokens ?? 0,
      cached_tokens: usage?.cachedTokens ?? 0,
      duration_ms: Date.now() - startTime,
      success: success ? 1 : 0,
      error_message: errorMessage,
      cost,
    })
  } catch { /* 记账失败不影响派发 */ }
}

/** 把子 agent 的 controller 绑到父的取消上（返回解绑函数）；父未在生成时（headless/独立调用）不绑 */
function linkParentAbort(controller: AbortController): () => void {
  const parent = activeAbortController
  if (!parent) return () => {}
  const onAbort = (): void => controller.abort()
  parent.signal.addEventListener('abort', onAbort, { once: true })
  return () => parent.signal.removeEventListener('abort', onAbort)
}

/**
 * 将移除或重生成回执交给主进程，在同一事务式配置写入中累加最新统计。
 */
async function recordLearningFeedback(kind: 'revert' | 'regeneration'): Promise<void> {
  try {
    await ipc.invoke('config:observe-compression', { kind })
  } catch {
    /* 学习统计失败不影响主流程 */
  }
}

/** 从消息内容生成会话标题 */
const generateTitle = (content: string, enhanced?: boolean): string => {
  // M8：P0-4 增强消息形如「更新角色：苏晚晴\n\n原文」——仅在调用方标明增强形态（enhanced 标志，
  // 仅 character 预路由设置 enhancedContent 时传 true）时取首段（增强句首）作标题；
  // 原先直接对全文截断会把用户原文粘进标题（首条 character 消息标题成「更新角色：苏晚晴 修改苏晚晴的…」）。
  // 普通多段用户消息 / /skill 注入消息非增强形态 → 保持对全文的既有截断行为（评审修复：首段截断不得无条件作用于所有含 \n\n 消息）。
  const source = enhanced ? (content.split(/\n\n/, 1)[0] ?? content) : content
  const cleaned = source.replace(/\s+/g, ' ').trim()
  return cleaned.length > 24 ? cleaned.slice(0, 24) + '…' : cleaned
}

/** 生成 /help 命令的帮助文本 */
const generateHelpText = (): string => {
  const toolCount = toolRegistry.listAll().length
  const skillCount = skillRegistry.listAll().length
  const lines: string[] = [
    t('agent.helpTitle'),
    '',
    t('agent.helpCommands'),
    ...getAllSlashCommands().filter(cmd => cmd.source === 'builtin_command')
      .map(cmd => '- `/' + cmd.name + '` — ' + cmd.description),
    '',
    t('agent.helpMention'),
    '',
    t('agent.helpTools'),
    t('agent.helpToolCount').replace('{n}', String(toolCount)).replace('{m}', String(skillCount)),
    '',
    t('agent.helpSkills'),
  ]
  for (const s of skillRegistry.listAll()) {
    lines.push('- `/' + s.metadata.name + '` — ' + s.metadata.description)
  }
  lines.push('', t('agent.helpFooter'))
  return lines.join('\n')
}

/** `/技能名` 注入的 token 上限（B 档第一轮）：超出则截断并提示可用 skill 工具加载全文 */
const SKILL_INJECT_MAX_TOKENS = 2000

// 写作计划、审阅与回顾只读项目资料，不启动工作流或委派任务。
const WRITING_READ_TOOLS = [
  'read_project_state', 'read_architecture', 'read_blueprint', 'list_chapters',
  'read_drafts', 'read_characters', 'search_knowledge', 'query_foreshadowing', 'list_outline',
]

// 压缩的最小有效降幅（B 档第二轮 B2）与历史预算已迁到用户偏好：见 compaction-prefs
// （§7.1-C2：默认值与旧常量逐字一致 —— 200 / 4000）

// ===== 前缀记账（B 档第二轮 B4）：只记不拦 =====
// 基线状态已抽到 `prefix-baseline` 模块（P0-1：可重置 + 可单测）；此处只保留调用点。

// ===== Tool 确认回调管理 =====
/** 存储待确认的 Tool 回调（A 档：随决策携带提案 / 项目路径 / 参数，供「始终允许」固化规则） */
const pendingConfirmations = new Map<string, {
  resolve: (confirmed: boolean) => void
  decision?: ApprovalDecision
  projectPath?: string | null
  args?: Record<string, unknown>
  isCurrent?: () => boolean
}>()

/** 当前活跃的 AbortController（用于取消 ReAct 循环） */
let activeAbortController: AbortController | null = null

/** 当前活跃的流式 LLM 请求 ID（llm:cancel 真正取消底层生成，替代无效的 assistantMsg.id） */
let activeStreamRequestId: string | null = null

/** 生成序号 — 取消后立即发新消息时，旧请求的 onDone/onError 晚到不覆盖新状态 */
let generationSeq = 0
// task 工具本身串行等待，不占用读取槽。仅允许当前会话的子任务共享父请求额度。
let runningTurn: { conversation: string; turn: TurnControl } | undefined
let idleCompaction: { sequence: number; model: ModelProfile; source: AgentConversation;
  projectIsCurrent: () => boolean; range: ReturnType<typeof planClosedCompactionRange> } | undefined

/**
 * 前缀基线重置（P0-1 修复）：基线是**模块级跨轮状态**（`prefix-baseline` 模块），
 * 不随会话切换重置时，新会话首轮的「前缀：已变化（共享 N 字符）」与「缓存命中归零」告警
 * 是拿**上一个会话**的 system 段在比 —— 面板与日志都会说谎。
 * 与 `clearReadState()` 同址调用（同一类「跨会话模块级状态」）。
 * ⚠️ `/clear` **不重置**：同一会话内 system 段确实变了（M1 被清），如实报告才对。
 */

/** archive 恢复请求序号 — 快速启动/重复调用时旧请求晚到不覆盖新状态 */
let archiveLoadSeq = 0
let persistTimer: { id: string; handle: ReturnType<typeof setTimeout> } | null = null
const pendingArchiveMutations = new Map<string, Promise<boolean>>()

function cancelArchivePersistTimer(): void {
  if (persistTimer) clearTimeout(persistTimer.handle)
  persistTimer = null
}

/** 同一会话的归档写入和删除按调用顺序执行，防止旧快照覆盖已确认的新快照。 */
async function mutateArchive(id: string, action: () => Promise<{ success: boolean }>): Promise<boolean> {
  const pending = pendingArchiveMutations.get(id)
  const run = async () => {
    try {
      if ((await action())?.success === true) return true
    } catch { /* IPC 拒绝和主进程失败回执都需要报告。 */ }
    console.warn('[Agent] 会话归档操作失败:', id)
    return false
  }
  const mutation = pending ? pending.then(run) : run()
  pendingArchiveMutations.set(id, mutation)
  try {
    return await mutation
  } finally {
    if (pendingArchiveMutations.get(id) === mutation) pendingArchiveMutations.delete(id)
  }
}

/** 归档删除失败时保留其引用的原文，供重启后恢复会话。 */
async function deleteConversationArchive(id: string): Promise<void> {
  if (await mutateArchive(id, () => ipc.invoke('fs:agent-archive-delete', id))) {
    await deleteAllOriginals(id).catch(() => { /* 分卷清理失败不阻断 */ })
  }
}

function updateLedgerSession(id: string, session: LedgerSession): void {
  useAgentStore.setState(state => ({ ledgerSessions: new Map(state.ledgerSessions).set(id, session) }))
}

function removeConversationFromStore(id: string): boolean {
  useAgentStore.setState(state => {
    const conversations = state.conversations.filter(conversation => conversation.id !== id)
    const activeConversationId = state.activeConversationId === id ? (conversations[0]?.id ?? null) : state.activeConversationId
    return { conversations, activeConversationId, sendObservations: {},
      contextDetails: activeConversationId === state.activeConversationId ? state.contextDetails : null }
  })
  // 删除后可能切换会话，文件读取和缓存观测都需要重新建立。
  clearReadState()
  resetPrefixBaseline()
  return true
}

function applyRestoredPending(baseline: AgentConversation, raw: string | null): boolean {
  const { id } = baseline
  const latest = useAgentStore.getState().conversations.find(conversation => conversation.id === id)
  // 重启前的待写视图确认保存后才能替换已恢复会话，同时保留重试过程中发生的新编辑。
  if (!latest || serializeArchive(latest) !== serializeArchive(baseline)) return false
  if (raw === null) return removeConversationFromStore(id)
  const saved = parseArchive(raw)
  if (!saved || saved.id !== id) return false
  useAgentStore.setState(state => {
    const sendObservations = { ...state.sendObservations }
    delete sendObservations[id]
    return { sendObservations, conversations: state.conversations.map(conversation => conversation.id === id ? saved : conversation) }
  })
  return true
}

function connectedLedger(result: ConversationPilotRead): LedgerSession | undefined {
  if (result.status !== 'active') return undefined
  const session: LedgerSession = { source: result.source, archive: result.archive, originals: result.originals }
  const request = result.pendingWrite
  if (request && !request.checkpoint) {
    const baseline = parseArchive(result.archive)
    if (baseline) session.pending = { request, restored: true, afterSaved: () => applyRestoredPending(baseline, request.archive) }
  }
  return session
}

function ledgerFailure(key: typeof ledgerBlockText[keyof typeof ledgerBlockText] | 'cmd.ledgerPending' | 'cmd.ledgerUnavailable' | 'cmd.ledgerCandidateExpired'): void {
  const message = t(key)
  renderLog('warn', 'Save:AgentLedger', message)
  toast.error(message)
}

/** 主进程可能已经提交，重试必须使用同一操作 ID、来源水位和内容。 */
async function sendLedgerWrite(id: string, session: LedgerSession, pending: LedgerPending): Promise<{ success: boolean }> {
  const { request, afterSaved } = pending
  const result = await ipc.invoke('fs:agent-ledger-write', request).catch(() => null)
  if (result?.status === 'saved') {
    if (pending.restored && session.source && result.source.revision <= session.source.revision) {
      // 落盘后清理待写记录可能失败。历史回执只确认该操作，当前恢复视图仍采用较新的水位。
      updateLedgerSession(id, { ...session, pending: undefined })
      return { success: true }
    }
    const next = { source: result.source, archive: request.archive,
      originals: request.originals === undefined ? session.originals : request.originals }
    updateLedgerSession(id, next)
    if (!afterSaved || afterSaved()) return { success: true }
    // 竞争期间产生的新编辑仍在内存，不能拿已推进的水位覆盖刚提交的投影。
    updateLedgerSession(id, { ...next, blocked: 'conflict' })
    ledgerFailure('cmd.ledgerConflict')
    return { success: false }
  }
  if (result?.status === 'conflict' || result?.status === 'invalid') {
    updateLedgerSession(id, { ...session, pending, blocked: result.status })
    ledgerFailure(result.status === 'conflict' ? 'cmd.ledgerConflict' : 'cmd.ledgerInvalid')
  } else {
    updateLedgerSession(id, { ...session, pending: { ...pending, unknownReceipt: pending.unknownReceipt || !result } })
    ledgerFailure('cmd.ledgerPending')
  }
  return { success: false }
}

function retryLedgerWrite(id: string, session: LedgerSession, pending: LedgerPending): Promise<{ success: boolean }> {
  if (pending.retryIfCurrent?.() !== false) return sendLedgerWrite(id, session, pending)
  // 主进程确认未提交时可丢弃过期候选。回执丢失时先锁住当前来源，避免提交过期摘要或覆盖已提交投影。
  updateLedgerSession(id, pending.unknownReceipt ? { ...session, blocked: 'uncertain' } : { ...session, pending: undefined })
  ledgerFailure(pending.unknownReceipt ? 'cmd.ledgerUncertain' : 'cmd.ledgerCandidateExpired')
  return Promise.resolve({ success: false })
}

function queueLedgerWrite(
  id: string,
  prepare: (session: LedgerSession) => LedgerPayload | undefined | Promise<LedgerPayload | undefined>,
  afterSaved?: () => boolean,
  isCurrent?: () => boolean,
  retryIfCurrent?: () => boolean,
): Promise<boolean> {
  return mutateArchive(id, async () => {
    const before = useAgentStore.getState().ledgerSessions.get(id)
    if (!before?.source || before.pending || before.pendingFork || before.blocked) return { success: false }
    const payload = await prepare(before)
    const session = useAgentStore.getState().ledgerSessions.get(id)
    if (!payload || !session?.source || session.pending || session.pendingFork || session.blocked
      || (isCurrent && !isCurrent())) return { success: false }
    if (payload.archive === session.archive && payload.originals === undefined && !payload.checkpoint && !afterSaved) {
      return { success: true }
    }
    const request = { ...payload, source: session.source, operationId: crypto.randomUUID() }
    return sendLedgerWrite(id, session, { request, afterSaved, retryIfCurrent })
  })
}

type LedgerPayload = Omit<ConversationPilotWrite, 'source' | 'operationId'>

async function sendLedgerFork(id: string, session: LedgerSession, pendingFork: LedgerForkPending): Promise<{ success: boolean }> {
  const result = await ipc.invoke('fs:agent-ledger-fork', pendingFork.request).catch(() => null)
  const childSession = result && connectedLedger(result)
  const child = childSession?.archive && parseArchive(childSession.archive)
  if (childSession && child && child.id === pendingFork.request.childId) {
    updateLedgerSession(id, { ...session, pendingFork: undefined })
    const store = useAgentStore.getState()
    if (!store.conversations.some(conversation => conversation.id === child.id)) {
      updateLedgerSession(child.id, childSession)
      useAgentStore.setState({ conversations: [child, ...store.conversations] })
    }
    if (pendingFork.openIfCurrent()) store.selectConversation(child.id)
    return { success: true }
  }
  updateLedgerSession(id, { ...session, pendingFork })
  ledgerFailure('cmd.ledgerPending')
  return { success: false }
}

/** 分叉由主进程从已确认水位读取，继承相应的分卷和结果引用。 */
function forkLedger(source: AgentConversation, through: number | null, title: string): string | null {
  const state = useAgentStore.getState()
  if (state.generating || state.ledgerActivationId === source.id) return null
  const project = captureAgentProject()
  const selected = state.activeConversationId
  const childId = genId()
  const archive = serializeArchive(source)
  void mutateArchive(source.id, async () => {
    const latest = useAgentStore.getState()
    const live = latest.conversations.find(conversation => conversation.id === source.id)
    const session = latest.ledgerSessions.get(source.id)
    if (!project.isCurrent() || !session?.source || session.pending || session.pendingFork || session.blocked || !live) return { success: false }
    // 排队期间历史发生变化后，原下标已不能代表调用方选择的消息。
    if (latest.generating || serializeArchive(live) !== archive) return { success: false }
    if (session.archive !== archive) {
      const saved = await sendLedgerWrite(source.id, session, {
        request: { source: session.source, operationId: genId(), archive },
      })
      if (!saved.success || !project.isCurrent()) return { success: false }
    }
    const confirmed = useAgentStore.getState().ledgerSessions.get(source.id)
    if (!confirmed?.source) return { success: false }
    return sendLedgerFork(source.id, confirmed, {
      request: { source: confirmed.source, childId, operationId: genId(), through, title },
      openIfCurrent: () => project.isCurrent() && useAgentStore.getState().activeConversationId === selected,
    })
  })
  return childId
}

type LedgerProjection = {
  added?: { batch: number; messages: AgentMessage[] }
  removed?: number[]
  clearOriginals?: boolean
  checkpoint?: ConversationPilotWrite['checkpoint']
  clearObservation?: boolean
  assistantMessageId?: string
}

/** 会话视图与分卷一起更新，确认成功后才替换界面中的历史。 */
function saveLedgerProjection(
  source: AgentConversation, patch: Partial<AgentConversation>, isCurrent: () => boolean, options: LedgerProjection = {},
): Promise<boolean> {
  const { id } = source
  const matches = captureCompactionSource(source)
  const updatedAt = Date.now()
  const find = () => useAgentStore.getState().conversations.find(c => c.id === id)
  return queueLedgerWrite(id, async session => {
    let conversation = find()
    if (!conversation || !isCurrent() || !matches(conversation)) return undefined
    if (options.checkpoint && session.source) {
      const archive = serializeArchive(conversation)
      if (archive !== session.archive) {
        // 重启净化或工具回执可能改变投影。先确认非候选视图，再按同一队列的新水位提交摘要。
        const baseline = await sendLedgerWrite(id, session, { request: { source: session.source, operationId: genId(), archive } })
        conversation = find()
        if (!baseline.success || !conversation || !isCurrent() || !matches(conversation)) return undefined
      }
    }
    const result: Pick<ConversationPilotWrite, 'archive' | 'originals' | 'checkpoint'> = {
      archive: serializeArchive({ ...conversation, ...patch, updatedAt }),
      checkpoint: options.checkpoint,
    }
    if (options.clearOriginals) result.originals = null
    else if (options.added || options.removed?.length) {
      const originals = updateLedgerOriginals(session.originals ?? null, options.removed ?? [], options.added)
      if (!originals) return undefined
      result.originals = originals.content
    }
    return result
  }, () => {
    const latest = useAgentStore.getState().conversations.find(c => c.id === id)
    if (!latest) return false
    let confirmed = patch
    if (!matches(latest)) {
      const assistant = options.assistantMessageId && latest.messages.find(message => message.id === options.assistantMessageId)
      // 自动压缩保存回执迟到时，只合并同一轮助手占位符的终止状态。
      if (!assistant || !patch.messages || !matches({ ...latest, messages: source.messages })
        || latest.messages.length !== source.messages.length
        || latest.messages.some((message, index) => message !== source.messages[index]
          && (message !== assistant || source.messages[index].id !== assistant.id))) return false
      confirmed = { ...patch, messages: patch.messages.map(message => message.id === assistant.id ? assistant : message) }
    }
    useAgentStore.setState(state => {
      const sendObservations = { ...state.sendObservations }
      if (options.clearObservation) delete sendObservations[id]
      return { sendObservations, conversations: state.conversations.map(c => c.id === id ? { ...c, ...confirmed, updatedAt } : c) }
    })
    return true
  }, () => isCurrent() && matches(find()))
}

/** 旧档的手动压缩与重生成共用回执。写入成功且来源仍有效后，再更新界面。 */
function saveLegacyCompactionProjection(
  source: AgentConversation, patch: Partial<AgentConversation>, isCurrent: () => boolean, clearObservation = false,
): Promise<boolean> {
  const { id } = source
  const matches = captureCompactionSource(source)
  const find = () => useAgentStore.getState().conversations.find(conversation => conversation.id === id)
  return mutateArchive(id, async () => {
    const live = find()
    if (!live || !isCurrent()) return { success: false }
    const updatedAt = Date.now()
    const result = await ipc.invoke('fs:agent-archive-write', id, serializeArchive({ ...live, ...patch, updatedAt }))
    if (!result?.success) return { success: false }
    const latest = find()
    // 回执期间编辑或切换来源时，写回最新会话。删除操作已经在同一队列排队。
    if (!isCurrent() || !matches(latest)) {
      if (latest) await ipc.invoke('fs:agent-archive-write', id, serializeArchive(latest))
      return { success: false }
    }
    useAgentStore.setState(state => {
      const sendObservations = clearObservation ? { ...state.sendObservations } : state.sendObservations
      if (clearObservation) delete sendObservations[id]
      return {
        sendObservations,
        conversations: state.conversations.map(conversation => conversation.id === id
          ? { ...conversation, ...patch, updatedAt } : conversation),
      }
    })
    return { success: true }
  })
}

// ===== 子 agent 派发（C 档第二轮）=====
/** 运行中的子 agent（sessionId → controller）：单个取消与父取消传播用 */
const activeSubAgents = new Map<string, AbortController>()
/** 运行中子 agent 的飞行请求 id（sessionId → requestIds）：取消时一并 llm:cancel */
const activeSubAgentRequests = new Map<string, Set<string>>()
/** 待审批卡当前挂起的 resolve（顺序执行 ⇒ 同一时刻至多一张卡）。
 *  用「持有对象」而非裸 let：模块级 let 在本文件跨函数的 CFA 收窄会让 `x?.()` 被判为 never */
const pendingSubAgent = { resolve: null as ((allow: boolean) => void) | null }

// ===== Zustand Store =====

export const useAgentStore = create<AgentState>()((set, get) => ({
  conversations: [],
  activeConversationId: null,
  ledgerSessions: new Map(),
  ledgerActivationId: null,
  showHistory: false,
  memoryView: false,
  generating: false,
  agentProgress: null,
  subAgentProgress: {},
  activeRequestId: null,
  pendingSubAgentConfirmation: null,
  pendingToolApproval: null,
  toolsInitialized: false,
  sendObservations: {},
  tokenEngineDegraded: false,
  manualCompaction: null,
  contextDetails: null,
  setContextDetailsOpen: (open) => {
    if (open) get().initializeTools()
    const { currentProject, projectSession } = useProjectStore.getState()
    set({ contextDetails: open ? { projectSession, projectPath: currentProject?.path, conversationId: get().activeConversationId } : null })
  },

  ...createManualCompactionSession({
    get,
    setView: manualCompaction => set({ manualCompaction }),
    modelFor: resolveChatModelId,
    characterNames: () => useCharacterStore.getState().characters.map(character => character.name),
    usesLedger: id => get().ledgerSessions.has(id),
    report: (kind, message) => {
      if (kind !== 'info') renderLog(kind === 'error' ? 'error' : 'info', 'Save:AgentCompaction', message)
      toast[kind](message)
    },
    save: async (source, patch, isCurrent, candidate) => {
      if (get().ledgerSessions.has(source.id)) {
        const checkpoint = candidate?.checkpoint
        const removed = source.compressed?.filter(batch => !patch.compressed?.some(kept => kept.batch === batch.batch))
        const saved = await saveLedgerProjection(source, patch, isCurrent, {
          clearObservation: true,
          removed: removed?.map(batch => batch.batch),
          added: candidate && { batch: candidate.checkpoint.batch, messages: candidate.originals },
          checkpoint: checkpoint?.manualCheckpoint && candidate && {
            id: checkpoint.manualCheckpoint.id, batch: checkpoint.batch, summary: checkpoint.summary, facts: candidate.facts,
          },
        })
        if (saved && !candidate && removed?.[0]?.compressionTrial) {
          void recordTrialObservation(removed[0].compressionTrial, true, false)
        }
        return saved
      }
      return saveLegacyCompactionProjection(source, patch, isCurrent, true)
    },
  }),

  getActiveConversation: () => {
    const { conversations, activeConversationId } = get()
    return conversations.find(c => c.id === activeConversationId) ?? null
  },

  initializeTools: () => {
    if (get().toolsInitialized) return
    registerBuiltinTools()
    // 加载 Skill（内置 + 用户 + 项目级）
    skillRegistry.loadAll().catch(e => console.warn('[Agent] Skill 加载失败:', e))
    // 初始化 Token 引擎（异步，不阻塞）；S1：降级必须**可见**——用启发式时全部预算变保守，
    // 用户会看到"压缩比预期更早触发"，所以要同时落日志与面板标记，而不是只 console.warn
    void initTokenEngine().then(state => {
      if (state !== 'heuristic') return
      set({ tokenEngineDegraded: true })
      renderLog('warn', 'Agent', t('engine.tokenEngineDegraded'))
    }).catch(e => console.warn('[Agent] Token 引擎初始化失败:', e))
    set({ toolsInitialized: true })
  },

  createConversation: (opts?: { roleplayCharacter?: string; title?: string; projectPath?: string; projectName?: string }) => {
    // 确保 Tool 已初始化
    get().initializeTools()

    const llmStore = useLLMStore.getState()
    const project = useProjectStore.getState().currentProject
    const newConv: AgentConversation = {
      id: genId(),
      title: opts?.title ?? t('agent.newConversation'),
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      // 不再写 mode：思考等级是全局配置（useThinkingStore），运行时只读它
      modelId: llmStore.defaultModelId,
      roleplayCharacter: opts?.roleplayCharacter,
      // 显式指定优先（历史面板的「在该工作区新建对话」）；未指定则取当前项目（普通新建）
      projectPath: opts?.projectPath ?? project?.path,
      projectName: opts?.projectName ?? project?.name,
    }
    set(state => ({
      conversations: [newConv, ...state.conversations],
      activeConversationId: newConv.id,
      showHistory: false,
      memoryView: false,
      contextDetails: null,
      // P0-1：切到新会话，旧读数即失效（仅内存态观测）
      sendObservations: {},
    }))
    // 新建会话后清空读去重状态：新会话的重复读应重新全量注入（上下文不同）
    clearReadState()
    resetPrefixBaseline()   // P0-1：前缀基线同理（跨会话比较 = 面板/日志说谎）
    get().persistCurrent(newConv.id)
    return newConv
  },

  selectConversation: (id) => {
    // P0-1：切换会话清空实发观测（不串数据）
    set({ activeConversationId: id, showHistory: false, memoryView: false, sendObservations: {}, contextDetails: null })
    // 切换会话后清空读去重状态：新会话的重复读应重新全量注入（上下文不同）
    clearReadState()
    resetPrefixBaseline()   // P0-1：切换会话后首轮不与上一会话的前缀比较
  },

  deleteConversation: (id) => {
    if (get().ledgerActivationId === id) return
    if (get().ledgerSessions.has(id)) {
      if ((get().activeConversationId === id && get().generating)
        || (get().manualCompaction?.conversationId === id && get().manualCompaction?.stage === 'saving')) {
        toast.info(t('cmd.ledgerIdle'))
        return
      }
      void queueLedgerWrite(id, () => ({ archive: null }), () => removeConversationFromStore(id))
    } else {
      removeConversationFromStore(id)
      void deleteConversationArchive(id)
    }
  },

  clearAll: () => {
    for (const { id } of get().conversations) get().deleteConversation(id)
  },

  toggleHistory: () => {
    set(state => ({ showHistory: !state.showHistory, memoryView: false, contextDetails: null }))
  },

  setShowHistory: (show) => {
    set({ showHistory: show, memoryView: false, contextDetails: null })
  },

  toggleMemoryView: () => {
    set(state => ({ memoryView: !state.memoryView, showHistory: false, contextDetails: null }))
  },

  setMemoryView: (show) => {
    set({ memoryView: show, showHistory: false, contextDetails: null })
  },

  setModelId: (modelId) => {
    const conv = get().getActiveConversation()
    if (!conv || get().ledgerActivationId === conv.id) return
    set(state => ({
      conversations: state.conversations.map(c =>
        c.id === conv.id ? { ...c, modelId } : c
      ),
    }))
    if (get().ledgerSessions.has(conv.id)) void get().persistCurrent(conv.id)
  },

  sendMessage: async (content, images, resume) => {
    const source = get().getActiveConversation()
    const checkpoint = resume && source?.messages.at(-1)
    const previous = checkpoint?.turn
    const original = previous && source?.messages.find(m => m.role === 'user' && m.id === previous.requestId)
    if (resume) {
      // 只恢复当前会话末尾的普通文本请求，绝不重新执行斜杠命令、附件或已提交的写操作。
      if (!source || !original || !previous || previous.conversation !== source.id || checkpoint?.id !== resume.messageId
        || !['paused', 'budget'].includes(previous.reason) || original.images?.length || original.content.trimStart().startsWith('/')
        || !Number.isSafeInteger(resume.extra) || resume.extra < 0 || (previous.remaining === 0 && !resume.extra)
        || !Number.isSafeInteger(previous.steps) || previous.steps < 0 || !Array.isArray(previous.allowedTools)) {
        toast.error(t('turn.expired'))
        return
      }
      content = original.content
    }
    if (images?.length) {
      const selected = resolveChatModelId(get().getActiveConversation())
      const profile = useLLMStore.getState().models.find(model => model.id === selected)
      try {
        // 在归档和出站前拒绝无效附件，避免本地斜杠命令吞掉已选择的图片。
        if (content.trimStart().startsWith('/')) throw new LLMNativeInputError()
        providerRequestInput(profile?.protocol, [{ role: 'user', content, images }], [], profile?.inputTypes?.includes('image'))
      } catch (error) {
        if (!(error instanceof LLMNativeInputError)) throw error
        toast.error(error.message)
        return
      }
      if (!content.trim()) content = t('agent.imageOnlyPrompt')
    }
    const trimmedContent = content.trim()
    if (!trimmedContent) return
    if (isLedgerCommand(trimmedContent)) {
      const { args } = parseSlashCommand(trimmedContent)
      if (!['--enable', '--retry', '--export'].includes(args)) {
        toast.info(t('cmd.ledgerUsage'))
        return
      }
      const state = get()
      const active = state.getActiveConversation()
      if (!active || state.generating || state.ledgerActivationId || (state.manualCompaction?.conversationId === active.id
        && ['queued', 'running', 'saving', 'preview'].includes(state.manualCompaction.stage))) {
        toast.info(t('cmd.ledgerIdle'))
        return
      }
      const { id } = active
      const session = state.ledgerSessions.get(id)
      if (args === '--export') {
        if (!session) {
          toast.info(t('cmd.ledgerUsage'))
          return
        }
        const project = captureAgentProject()
        const directory = await ipc.invoke('dialog:select-folder').catch(() => null)
        if (!directory || !project.isCurrent() || get().activeConversationId !== id) return
        const exported = await ipc.invoke('fs:agent-ledger-export', id, directory).catch(() => null)
        const path = exported?.path
        if (exported?.success && path) toast.success(t('cmd.ledgerExported').replace('{path}', () => path))
        else toast.error(t('cmd.ledgerExportFailed'))
        return
      }
      if (args === '--retry') {
        const saved = await mutateArchive(id, () => {
          const latest = get().ledgerSessions.get(id)
          if (latest?.blocked) ledgerFailure(ledgerBlockText[latest.blocked])
          if (!latest || latest.blocked) return Promise.resolve({ success: false })
          if (latest.pending) return retryLedgerWrite(id, latest, latest.pending)
          if (latest.pendingFork) return sendLedgerFork(id, latest, latest.pendingFork)
          return Promise.resolve({ success: false })
        })
        if (saved && (session?.pending?.restored || session?.pending?.request.archive === null || await get().persistCurrent(id))) {
          toast.success(t('cmd.ledgerRetrySaved'))
        }
        return
      }
      if (session?.source) {
        toast.info(t('cmd.ledgerEnabled'))
        return
      }
      const project = captureAgentProject()
      if (persistTimer?.id === id) {
        clearTimeout(persistTimer.handle)
        persistTimer = null
      }
      set({ ledgerActivationId: id })
      try {
        // 等同一会话的旧写入全部结束，只启用与当前渲染视图一致的档案。
        const enabled = await mutateArchive(id, async () => {
          const current = get().getActiveConversation()
          if (!project.isCurrent() || current?.id !== id) return { success: false }
          const currentArchive = serializeArchive(current)
          const disk = session?.activationArchive ?? await ipc.invoke('fs:agent-archive-read', id)
          const normalized = disk && parseArchive(disk)
          if (!disk || (currentArchive !== disk && (!normalized || currentArchive !== serializeArchive(normalized)))) {
            ledgerFailure('cmd.ledgerConflict')
            return { success: false }
          }
          if (!project.isCurrent() || get().activeConversationId !== id) return { success: false }
          const result = await ipc.invoke('fs:agent-ledger-activate', id, disk).catch(() => {
            // 回执丢失期间按账本会话保护，之后用相同启用命令重新确认。
            updateLedgerSession(id, { activationArchive: disk })
            return { status: 'unavailable' } as const
          })
          const next = result && connectedLedger(result)
          if (!next) return { success: false }
          const latest = get().conversations.find(conversation => conversation.id === id)
          if (!latest || serializeArchive(latest) !== currentArchive
            || (result?.status === 'active' && !result.activated && next.archive !== disk)) {
            updateLedgerSession(id, { ...next, blocked: 'conflict' })
            ledgerFailure('cmd.ledgerConflict')
            return { success: false }
          }
          updateLedgerSession(id, next)
          if (next.archive && next.archive !== disk) {
            const migrated = parseArchive(next.archive)
            if (migrated) set(state => ({ conversations: state.conversations.map(c => c.id === id ? migrated : c) }))
          }
          return { success: true }
        })
        toast[enabled ? 'success' : 'error'](t(enabled ? 'cmd.ledgerEnabled' : 'cmd.ledgerActivationFailed'))
      } catch {
        toast.error(t('cmd.ledgerActivationFailed'))
      } finally {
        set({ ledgerActivationId: null })
      }
      return
    }
    const { activeConversationId, ledgerActivationId, ledgerSessions } = get()
    if (activeConversationId && ledgerActivationId === activeConversationId) return
    if (isContextCommand(trimmedContent)) {
      if (trimmedContent !== '/context') {
        toast.info(t('cmd.contextUsage'))
        return
      }
      const modelId = resolveChatModelId(get().getActiveConversation())
      if (!useLLMStore.getState().models.some(model => model.id === modelId && model.contextWindow > 0)) {
        toast.info(t('agent.noModel'))
        return
      }
      get().setContextDetailsOpen(true)
      return
    }
    const ledgerSession = activeConversationId ? ledgerSessions.get(activeConversationId) : undefined
    if (ledgerSession && (!ledgerSession.source || ledgerSession.pending || ledgerSession.pendingFork || ledgerSession.blocked)) {
      ledgerFailure(ledgerSession.blocked ? ledgerBlockText[ledgerSession.blocked]
        : ledgerSession.pending || ledgerSession.pendingFork ? 'cmd.ledgerPending' : 'cmd.ledgerUnavailable')
      return
    }
    if (isCompactCommand(trimmedContent)) return get().requestManualCompaction(trimmedContent.slice('/compact'.length))
    const state = get()
    if (state.generating || (state.manualCompaction?.stage === 'saving'
      && state.manualCompaction.conversationId === state.activeConversationId)) return

    // 确保 Tool 已初始化
    get().initializeTools()

    // ===== P0-4: / 命令拦截 =====
    let writingPrompt: string | undefined
    let writingExperienceTask: 'writing' | 'revision' | undefined
    if (trimmedContent.startsWith('/')) {
      const { command, args } = parseSlashCommand(trimmedContent)
      if (command) {
        switch (command.name) {
          case 'clear': {
            const activeConv = get().getActiveConversation()
            if (activeConv) {
              const patch = { messages: [], rollingSummary: undefined, rollingSummaryInvalidated: undefined,
                compressed: undefined, subSessions: undefined }
              if (get().ledgerSessions.has(activeConv.id)) {
                await saveLedgerProjection(activeConv, patch, () => !get().generating, {
                  clearOriginals: true, clearObservation: true,
                })
                return
              }
              // ⚠️ P0 修复：/clear 必须同时重置滚动摘要与压缩批次——否则旧主题摘要
              //    继续注入新对话的 system 尾部（污染新主题），压缩卡片也残留旧对话
              set(state => ({
                conversations: state.conversations.map(c =>
                  c.id === activeConv.id
                    ? { ...c, ...patch }
                    : c
                ),
                // P0-1：/clear 后历史全清，实发观测同步失效
                sendObservations: {},
              }))
              // 清空后的会话归档先落盘，以免旧归档仍引用已删除的分卷。
              if (await get().persistCurrent(activeConv.id)) {
                void deleteAllOriginals(activeConv.id).catch(() => { /* 分卷清理失败不阻断 */ })
              }
            }
            return
          }
          case 'new':
            get().createConversation()
            return
          case 'help': {
            // 构造帮助信息作为系统消息
            const helpConv = get().getActiveConversation() ?? get().createConversation()
            const helpMsg: AgentMessage = {
              id: genId(), role: 'assistant', content: generateHelpText(), createdAt: Date.now(),
            }
            set(state => ({
              conversations: state.conversations.map(c =>
                c.id === helpConv.id ? { ...c, messages: [...c.messages, helpMsg] } : c
              ),
            }))
            if (get().ledgerSessions.has(helpConv.id)) void get().persistCurrent(helpConv.id)
            return
          }
          case 'plan':
          case 'review':
          case 'recap': {
            // 新增写作命令只为当前回复注入任务和本地阅读权限。
            const entry = writingSlashCommands[command.name]
            writingPrompt = t(entry.prompt).replace('{args}', () => args || t('cmd.currentContext'))
            if (command.name !== 'recap') writingExperienceTask = command.name === 'review' ? 'revision' : 'writing'
            break
          }
          case 'status': {
            // /status → 直接将 read_project_state 的结果展示
            // 不拦截，作为普通消息让 Agent 处理（它会调用 read_project_state）
            break
          }
          default:
            // Skill 命令：把 Skill 内容注入到用户消息中
            if (command.source === 'skill' && command.skill) {
              let skillContent = command.skill.content
              if (args) {
                skillContent = skillContent.replace(/\$\{args\}/g, args).replace(/\$1/g, args)
              }
              // 预算兜底（B 档第一轮）：单篇技能最大 1442 字、且每次调用都进会话历史 ——
              // 无上限的全量注入会让长技能持续占用上下文。截断并指明可用 skill 工具按需加载全文。
              const budgeted = truncateToTokenBudget(skillContent, SKILL_INJECT_MAX_TOKENS)
              const truncatedNotice = budgeted.length < skillContent.length
                ? `\n\n${t('agent.skillInjectTruncated')}`
                : ''
              // 改写 content：用户意图 + Skill 指令拼接
              content = `${t('agent.skillUsed').replace('{name}', command.skill.metadata.displayName ?? command.name).replace('{args}', args || t('agent.noExtraArgs'))}\n\n${budgeted}${truncatedNotice}`
            }
            break
        }
      }
    }

    // 确保有活跃会话（无则创建）
    let conv = get().getActiveConversation()
    if (!conv) {
      conv = get().createConversation()
    }
    const convId = conv.id

    // ===== 意图预路由（阶段 A）：本地识别 → 澄清 / 增强 / 交 ReAct（方案 B 2026-10-02）=====
    // 守卫：/ 前缀输入（/status 穿透分支、未知/自定义 skill 命令改写分支——皆未 return 到达此处）
    // 方案 B：本地分类不再执行任何东西（直出退场）——仅保留无动作产出：ambiguous→澄清、character→增强；
    // 其余 kind 一律返回 none 落 ReAct，由模型经 start_workflow 工具（确认后）执行
    // 附图的意图必须由视觉模型判断，避免本地文字澄清提前结束并漏掉附件。
    const intent = !resume && !images?.length && !trimmedContent.startsWith('/') ? detectWritingIntent(trimmedContent) : { kind: 'none' as const }
    let enhancedContent: string | undefined
    try {
      if (intent.kind !== 'none') {
        const res = await get().handleWritingIntent(intent, trimmedContent)
        if (res.status === 'handled') return
        enhancedContent = res.enhancedContent
        // P0-4：增强后文本同步替换 content——后续 userMsg/标题/RAG/@ 预取/enrichedUserMessage
        // 全部基于增强后文本执行（与 skill 注入改写 content 的既有手法一致）
        if (enhancedContent !== undefined) content = enhancedContent
      }
    } catch (error) {
      // 兜底（沿用 I2 评审结论；方案 B 2026-10-02 后直出已退场，handleWritingIntent 对异常一律 rethrow）：
      // 注入 `发生异常` 文案（与下方 ReAct try/catch 的既有形态一致）并 return——不让 sendMessage reject，
      // 会话保持可继续对话
      const errorMsg: AgentMessage = {
        id: genId(), role: 'assistant',
        content: '',
        createdAt: Date.now(),
        error: { message: String(error) },
      }
      set(state => ({
        conversations: state.conversations.map(c =>
          c.id === conv.id ? { ...c, messages: [...c.messages, errorMsg], updatedAt: Date.now() } : c
        ),
      }))
      get().persistCurrent(convId)
      return
    }
    // 未命中继续走原有 ReAct 链路——userMsg 构建处 content 取 enhancedContent ?? content.trim()

    // 构建用户消息（意图预路由 character 命中时 content 为增强后的完整请求——P0-4）
    const userMsg: AgentMessage = original ?? {
      id: genId(),
      role: 'user',
      content: enhancedContent ?? content.trim(),
      ...(images?.length ? { images: images.map(image => ({ ...image })) } : {}),
      createdAt: Date.now(),
    }

    // 构建占位助手消息（ReAct 循环中实时更新）
    const assistantMsg: AgentMessage = {
      id: genId(),
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      streaming: true,
      toolCalls: [],
      artifacts: [],
    }

    // 更新会话标题（取第一条用户消息）
    // M8（评审修复）：仅 P0-4 增强形态（enhancedContent 注入——character 预路由独有）传 enhanced 标志；
    //   普通多段用户消息与 /skill 注入消息无注入标志 → 保持对全文的既有截断行为
    const isFirstMsg = conv.messages.length === 0
    const newTitle = isFirstMsg ? generateTitle(content, enhancedContent !== undefined) : conv.title

    // 把用户消息 + 空助手消息写入会话
    set(state => ({
      generating: true,
      agentProgress: null,
      subAgentProgress: {},
      conversations: state.conversations.map(c =>
        c.id === convId
          ? {
              ...c,
              title: newTitle,
              messages: resume ? [...c.messages, assistantMsg] : [...c.messages, userMsg, assistantMsg],
              updatedAt: Date.now(),
            }
          : c
      ),
    }))
    // 消息写入即时落盘（leading 写 + 尾写防抖）：否则 archive 只有创建时的空壳快照，
    // 长会话刷新后无法完整恢复
    const initialSave = get().persistCurrent(convId)

    // 辅助函数：更新助手消息
    const updateAssistantMsg = (updater: (msg: AgentMessage) => AgentMessage) => {
      set(state => ({
        conversations: state.conversations.map(c =>
          c.id === convId
            ? {
                ...c,
                messages: c.messages.map(m =>
                  m.id === assistantMsg.id ? updater(m) : m
                ),
              }
            : c
        ),
      }))
    }

    // 记录本轮来源，取消后的迟到回执不得重新打开或覆盖会话。
    const mySeq = ++generationSeq
    const idle = idleCompaction
    idleCompaction = undefined
    const runtime = getAgentRuntimePorts()
    const projectSource = captureAgentProject(runtime)
    try {
      if (get().ledgerSessions.has(convId)) {
        const saved = await initialSave
        if (mySeq !== generationSeq || !get().generating) return
        if (!projectSource.isCurrent()) throw new Error(t('error.requestCancelled'))
        if (!saved) throw new Error(t('cmd.ledgerPending'))
      }
      const llmStore = useLLMStore.getState()
      const currentConv = get().conversations.find(c => c.id === convId)!
      // A 档动态策略：strategy='dynamic' 时按全局思考等级（用户可见的投入旋钮）决定路由层；
      // 静态（默认）保持现状 —— 直接取默认模型、不走路由（Agent 主对话此前完全绕过路由器）
      const agentMode = thinkingLevelSpec(useThinkingStore.getState().level).agentMode
      const modelId = resolveChatModelId(currentConv, agentMode)

      if (!modelId) {
        updateAssistantMsg(m => ({
          ...m, content: '', streaming: false, error: { message: t('agent.noModel'), code: 'NO_MODEL' },
        }))
        set({ generating: false })
        if (get().ledgerSessions.has(convId)) void get().persistCurrent(convId)
        return
      }

      // ===== W1 批 2：按模型档位解析上下文策略（窗口为主信号、路由档位为辅）=====
      // 强档（elite/长窗口）→ 少压多留 + 工具契约读全；弱档（budget/小窗口）→ 更早压 + 摘要更短。
      // 策略只提供**缺省值**：用户在手写 config.compaction 里给过的值优先（见 resolveCompactionPrefs defaults 参数）。
      const contextPolicy = resolveContextPolicyFor(modelId)
      const turnConfig = ipc.isElectron ? await ipc.invoke('config:get') : undefined
      if (mySeq !== generationSeq || !get().generating) return
      if (!projectSource.isCurrent()) throw new Error(t('error.requestCancelled'))
      const limits = turnConfig?.agentTurn
      const projectKey = JSON.stringify([projectSource.project?.id, projectSource.project?.path])
      if (previous && previous.project !== projectKey) throw new Error(t('turn.expired'))
      const allowance = previous?.remaining === undefined ? undefined : previous.steps + previous.remaining + (resume?.extra ?? 0)
      if (allowance !== undefined && (!Number.isSafeInteger(allowance) || allowance <= 0)) throw new Error(t('turn.invalid'))
      const turn = previous
        ? createTurn(previous.parallel, allowance, previous.autoContinue, userMsg.id, previous.steps)
        : createTurn(limits?.parallel, limits?.maxSteps, limits?.autoContinue, userMsg.id)
      const currentReads = runtime.tools.listAll().filter(tool => tool.isReadOnly && !tool.requiresConfirmation
        && tool.isConcurrencySafe && tool.name !== 'task').map(tool => tool.name)
      const allowedTools = previous ? currentReads.filter(name => previous.allowedTools?.includes(name))
        : writingPrompt ? WRITING_READ_TOOLS : undefined
      const snapshot = (receipt: import('../services/agent/turn').TurnReceipt) => ({
        ...receipt, conversation: convId, project: projectKey, allowedTools: allowedTools ?? currentReads,
      })

      // 构建系统提示词（含项目上下文 + Tool 列表 + 记忆分层；manual 硬门控需要本轮用户消息，
      // 只影响本轮 system 段、不进会话历史，故后续轮次不继承）
      const systemSegments = await buildAgentSystemSegmentsAsync(agentMode, content.trim(), {
        parallel: turn.width,
        toolBudgetTokens: contextPolicy.toolBudgetTokens,
        m1BudgetTokens: contextPolicy.m1BudgetTokens,
        l1BudgetTokens: contextPolicy.l1BudgetTokens,
        // W3（批 3）：仅弱档自动召回记忆（强模型自己会 @ / read_memory）
        autoRecall: contextPolicy.autoRecall,
      }, runtime)
      const systemAdditions: string[] = []
      if (writingPrompt) systemAdditions.push(writingPrompt)
      if (writingExperienceTask && !currentConv.roleplayCharacter) {
        const preference = await readWritingExperience(writingExperienceTask, projectSource.project?.path ?? null)
        if (!projectSource.isCurrent()) throw new Error(t('error.requestCancelled'))
        if (preference) systemAdditions.push(preference)
      }

      // ===== 角色试演注入：会话绑定角色卡时以角色身份回复（OOC 约束在 roleplay prompt 内） =====
      if (currentConv.roleplayCharacter) {
        const roleChar = useCharacterStore.getState().characters.find(c => c.name === currentConv.roleplayCharacter)
        if (roleChar) {
          systemAdditions.push(buildRoleplaySystemPrompt(roleChar))
        }
      }

      // ===== RAG 自动注入：向量搜索增强上下文 =====
      let retrievedContext = ''
      try {
        const ragResult = await retrieveContextForQuery(
          content.trim(),
          DEFAULT_RAG_CONFIG,
          undefined,
          runtime,
        )
        if (ragResult && ragResult.chunks.length > 0) {
          // ⚠️ M 级修复：标注检索片段的「非事实」语义——模型曾把检索结果当既定事实直接采信
          retrievedContext = `---\n## 知识库相关上下文（自动检索——以下片段为相关度排序的检索结果，可能与定稿有出入；涉及事实请以最新工具查询为准）\n\n${ragResult.formattedContext}`
          console.debug(`[Agent] ${getRAGSummary(ragResult)}`)
        }
      } catch {
        // RAG 失败不影响主流程
      }

      // ===== P1-5: @ 提及预取（Token 感知限制） =====
      const MENTION_MAX_TOKENS = 1200
      let enrichedUserMessage = content.trim()
      if (checkpoint) {
        const receipts = checkpoint.toolCalls?.filter(c => c.status === 'completed').slice(-8)
          .map(c => [c.toolName, c.id, c.resultReference?.uri ?? c.result?.slice(0, 800)])
        enrichedUserMessage += '\n\n' + t('turn.resumeHint') + '\n' + JSON.stringify(receipts ?? [])
      }
      const mentions = parseMentions(content.trim())
      if (mentions.length > 0) {
        // 同一目标被多次 @ 时只预取一次（如"对比 @架构 和 @架构"），避免重复注入 + 浪费预算；
        // 文件目标同用 read_file 工具，需按参数（路径）区分，不能只按 toolName 去重
        const prefetchCalls = mentionsToToolCalls(mentions)
          .filter((call, i, arr) => arr.findIndex(c =>
            c.toolName === call.toolName && JSON.stringify(c.args) === JSON.stringify(call.args)
          ) === i)
        const prefetchResults: string[] = []
        let prefetchTokens = 0
        for (const call of prefetchCalls) {
          if (prefetchTokens >= MENTION_MAX_TOKENS) break
          if (!projectSource.isCurrent()) break
          const tool = runtime.tools.get(call.toolName)
          if (tool) {
            try {
              const result = await tool.execute(call.args, runtime)
              if (result.success && result.content) {
                const availableBudget = MENTION_MAX_TOKENS - prefetchTokens
                const content = availableBudget > 0
                  ? truncateToTokenBudget(result.content, availableBudget)
                  : result.content
                const contentTokens = estimateTokens(content)
                // 文件预取用路径做标记（多文件时可区分来源），其余用工具名
                const label = call.toolName === 'read_file'
                  ? String((call.args as Record<string, unknown>).file_path ?? call.toolName)
                  : call.toolName
                prefetchResults.push(`[预加载上下文 @${label}]\n${content}`)
                prefetchTokens += contentTokens
              }
            } catch {
              // 预取失败不阻塞主流程
            }
          }
        }
        if (prefetchResults.length > 0) {
          // ⚠️ M 级修复：标注预取数据的时效性——预取后数据可能被修改（角色卡/架构编辑），
          //    模型曾基于过期数据作答
          enrichedUserMessage = `${enrichedUserMessage}\n\n---\n以下是系统预取的项目数据（约 ${prefetchTokens} tokens，可能已过期——涉及当前事实请以最新工具查询为准）：\n\n${prefetchResults.join('\n\n---\n\n')}`
        }
      }

      // 归档只保存结构化引用，预算和实发共用同一个补全后的历史视图。
      const chatModel = llmStore.models.find(model => model.id === modelId)
      const historyPayloads = new WeakMap<AgentMessage, LLMMessage>()
      const historyPayload = (message: AgentMessage): LLMMessage => {
        const cached = historyPayloads.get(message)
        if (cached) return cached
        const references = new Set<string>()
        if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
          for (const call of message.toolCalls) {
            const ref = call?.resultReference
            if (call?.status === 'completed' && isAgentResultReference(ref) && ref.conversationId === convId) references.add(ref.uri)
          }
        }
        const eligibleImages = chatModel?.inputTypes?.includes('image') ? message.images : undefined
        const parts = [message.error ? '' : message.content,
          message.images?.length && !eligibleImages ? t('agent.historyImageOmitted') : '',
          ...[...references].map(uri => t('engine.previousResultReference').replace('{reference}', uri))]
        const payload = { role: message.role, content: parts.filter(Boolean).join('\n\n'), ...(eligibleImages?.length ? { images: eligibleImages } : {}) }
        historyPayloads.set(message, payload)
        return payload
      }
      // 当前用户原文由引擎单独追加，失败回合只转发已经落盘的结果引用。
      const isHistoryMessage = (m: AgentMessage) => m.id !== userMsg.id && !m.streaming && m.role !== 'system'
        && (!m.error || historyPayload(m).content !== '')
      const preCompressMessages = currentConv.messages.filter(isHistoryMessage)
      const tokenCounts = new WeakMap<AgentMessage, number>()
      const messageTokens = (message: AgentMessage) => {
        const cached = tokenCounts.get(message)
        if (cached !== undefined) return cached
        const tokens = estimateTokens(historyPayload(message).content)
        tokenCounts.set(message, tokens)
        return tokens
      }
      const totalHistoryTokens = preCompressMessages.reduce((sum, m) => sum + messageTokens(m), 0)
      const inputLimits = chatModel && getChatInputLimits(chatModel)
      const meter = chatModel && createChatInputMeter(chatModel.protocol, enrichedUserMessage, userMsg.images)
      const historyInput = (messages: AgentMessage[]) =>
        messages.reduce((sum, m) => sum + (isHistoryMessage(m) ? meter?.historyInput(historyPayload(m)) ?? 0 : 0), 0)
      const initialHistoryInput = historyInput(preCompressMessages)
      let useAutomaticRecall = true
      let summarySection = systemSegments.memoryM1
      const buildSystem = (memoryM1: string, withRecall = useAutomaticRecall) => [
        assembleFinalPrompt({ ...systemSegments, memoryM1, autoRecall: withRecall ? systemSegments.autoRecall : '' }),
        ...systemAdditions,
        ...(withRecall && retrievedContext ? [retrievedContext] : []),
      ].join('\n\n')
      let systemPrompt = buildSystem(summarySection)
      const planFirstRequest = (wireHistory: number) => inputLimits && meter
        ? planAutomaticCompaction(meter.requiredInput(systemPrompt), wireHistory, inputLimits.preferred, inputLimits.hard)
        : undefined
      let initialPlan = planFirstRequest(initialHistoryInput)
      // 超窗时先移除未显式请求的召回，保留用户输入和主动添加的项目上下文。
      if (initialPlan && (initialHistoryInput > initialPlan.availableHistoryInput || initialPlan.stage === 'blocked')) {
        if (retrievedContext || systemSegments.autoRecall) {
          useAutomaticRecall = false
          systemPrompt = buildSystem(summarySection)
          initialPlan = planFirstRequest(initialHistoryInput)
        }
      }
      const requestPlan = initialPlan
      if (requestPlan?.stage === 'blocked') throw new Error(t('error.llmContextBudgetExceeded'))
      // 压缩偏好和工具额度复用发送时读取的配置快照。
      // W1 批 2：缺省值改由**档位策略**给（强档 90% / 弱档 60%）——用户显式写过的值仍然优先
      let prefs: CompactionPrefs = {
        ...DEFAULT_COMPACTION_PREFS,
        budgetPercent: contextPolicy.historyPercent,
      }
      // 自学习压缩 v1（默认关闭）：与 compaction 同一次 config:get 读取，零新增 IPC
      let learning: CompressionLearningState = defaultCompressionLearning()
      let paidStrategy = false
      let scheduleShadow: ((isCurrent: () => boolean) => Promise<void>) | undefined
      if (totalHistoryTokens > COMPACTION_HISTORY_MIN_TOKENS) {
        try {
          const cfg = turnConfig ?? await ipc.invoke('config:get')
          prefs = resolveCompactionPrefs(cfg, {
            ...DEFAULT_COMPACTION_PREFS,
            budgetPercent: contextPolicy.historyPercent,
          })
          learning = readFixedCompressionRules(cfg)
          const trialSettings = resolveLearningExperimentSettings(cfg?.learningExperiments)
          paidStrategy = trialSettings.paidStrategy && trialSettings.dailyLimitUsdMicros !== 0
        } catch { /* 读配置失败：用缺省（与旧行为逐字一致），不阻断对话 */ }
      }
      // 自学习压缩：有效最小降幅 = 用户值 × 学习倍率（关闭时逐字等于用户值）
      const effectiveMinChange = effectiveMinChangeTokens(prefs.minimumChangeTokens, learning)
      // 本轮学习事件采集（默认关闭时零副作用；见文末 applyCompressionOutcome 调用）
      let compressionAttempted = false
      let compressionSkipped = false
      let compressionSucceeded = false
      let compressionGainRatio: number | undefined
      let fidelityMissingKinds: FidelityEntityKind[] | undefined
      let fidelityWarned = false
      // 线③ 后续：百分比预算——预算 = clamp(模型窗口 × budgetPercent%, 1000, 上限)；
      // 无窗口信息回退固定 historyMaxTokens（旧模式）。
      // 2026-10-17 百万上下文时代：上限改为按窗口自动分档 300K / 600K / 1M（context-policy）。
      const HISTORY_MAX_TOKENS = computeHistoryBudget(
        prefs,
        chatModel?.contextWindowSource === 'fallback' ? undefined : chatModel?.contextWindow,
        contextPolicy.historyCeilingTokens,
      )
      // 首轮和工具续行共用摘要额度、原文归档及提交规则。
      const attemptAutomaticCompaction = async (
        source: AgentConversation, batch: AgentMessage[], rest: AgentMessage[], beforeTokens: number,
        continuation?: { sentById: ReadonlyMap<string, LLMMessage>; requiredExtraInput: number },
      ): Promise<boolean> => {
        if (!batch.length || compressionAttempted) return false
        try {
          compressionAttempted = true
          const usesLedger = get().ledgerSessions.has(convId)
          let facts: readonly string[] = []
          const matchesSource = captureCompactionSource(source)
          const dependencyHash = computeConversationDependencyHash({ messages: batch })
          const summaryModelId = runtime.models.forPurpose('summarize') ?? modelId
          // 摘要和分卷写盘都会让出执行权。提交前确认这轮仍持有同一份历史和摘要。
          const isSourceCurrent = () => {
            const state = get()
            return state.generating && state.activeConversationId === convId && mySeq === generationSeq && projectSource.isCurrent()
              && resolveChatModelId(source) === modelId
              && (runtime.models.forPurpose('summarize') ?? modelId) === summaryModelId
              && matchesSource(state.conversations.find(c => c.id === convId))
          }
          if (!isSourceCurrent()) throw new Error(t('ccr.regenerateSourceChanged'))
          const oldSummary = source.rollingSummaryInvalidated ? '' : source.rollingSummary ?? ''
          const hints = composeLearningHints(learning)
          const batchTokens = batch.reduce((sum, m) => sum + messageTokens(m), 0)
          const summaryModel = runtime.models.snapshot().models.find(model => model.id === summaryModelId)
          const strategyLocale = getCurrentLocale()
          const exp = paidStrategy && usesLedger && chatModel && summaryModel && inputLimits && meter
            ? await prepareAutomaticExperiment({
              enabled: true, source: get().ledgerSessions.get(convId)?.source, batch, previousSummary: oldSummary,
              model: chatModel, summaryModel, hints, outputLimit: contextPolicy.m1BudgetTokens,
              downstreamLimit: inputLimits.hard, taskAnchor: userMsg.content, taskId: userMsg.id,
              taskKind: writingExperienceTask ?? 'conversation', locale: strategyLocale,
              isCurrent: isSourceCurrent,
            }, () => ipc.invoke('config:compression-strategy')).catch(() => null)
            : null
          const measurements: SummaryRequestMeasurement[] = []
          const generateSummary = (maxTokens: number, observe = !!exp) => generateConversationSummary({
            oldSummary, batch, modelId, hints, maxTokens, isSourceCurrent,
            collectFacts: value => { facts = value },
            experiment: observe ? { measure: value => { measurements.push(value) } } : undefined,
          })
          const withRecall = useAutomaticRecall
          const countRest = historyInput(continuation ? rest.filter(message => continuation.sentById.has(message.id)) : rest)
          const countDownstream = (text: string) => (meter?.requiredInput(buildSystem(
            buildRollingSummarySection({ rollingSummary: text }, contextPolicy.m1BudgetTokens), withRecall,
          )) ?? 0) + countRest + (continuation?.requiredExtraInput ?? 0)
          let compressionTrial: CompressionTrialRef | undefined
          let trialSummary: string | undefined
          if (exp?.choice.trialId && isSourceCurrent()) {
            const trial = { poolKey: exp.poolKey, trialId: exp.choice.trialId,
              observationId: exp.frozen.sourceManifestHash, taskId: exp.taskId }
            let passed = false
            let observed = false
            try {
              // 即使试用失败后需要回退，候选调用也已经从独立额度预留，不会绕开每日限制。
              const result = await ipc.invoke('learning-experiment:run', {
                kind: 'strategy', sourceKey: exp.frozen.sourceManifestHash, modelId: summaryModelId,
                input: exp.candidatePrompt, maxOutputTokens: exp.candidateLimit,
                trial: { poolKey: trial.poolKey, trialId: trial.trialId, taskId: trial.taskId },
              })
              if (result.status === 'failed') observed = isSourceCurrent()
              if (result.status === 'completed') {
                const candidate = result.content
                const state = await ipc.invoke('config:compression-strategy')
                const allowed = state?.pools[trial.poolKey]
                if (isSourceCurrent() && allowed?.trialId === trial.trialId && allowed.phase !== 'baseline') {
                  observed = true
                  passed = !!result.usage && countDownstream(candidate) < countDownstream(oldSummary) + historyInput(batch)
                    && batchTokens - estimateTokens(candidate) >= effectiveMinChange
                    && assessCompressionOutput(exp.frozen, measuredCompressionOutput(
                      exp, 'candidate-v1', candidate, countDownstream(candidate),
                      { usage: result.usage, elapsedMs: result.elapsedMs }, sameCompactionOriginal(exp.frozen, batch),
                    )).issues.length === 0
                  if (passed) {
                    trialSummary = candidate
                    compressionTrial = trial
                    // 试用摘要可用于当前会话。经验账本只接已核验原文和正式观察。
                  }
                }
              }
            } catch {
              // 提供方失败只在同一来源和试用仍有效时记为失败，随后回到普通摘要。
              observed = isSourceCurrent()
            }
            if (observed && !passed) await recordTrialObservation(trial, false, false)
          }
          const summary = trialSummary ?? await generateSummary(exp?.baselineLimit ?? contextPolicy.m1BudgetTokens)

          // ===== B5 副作用回执：**头插**进摘要（评审 I6）=====
          // 尾部会被 M1 注入的 300-token 保头截断整段吃掉 → 防重放内容到不了模型
          const summaryWithReceipts = prependCompactionReceipts(batch, summary)

          // ===== P1-2：零成本保真检查（实体保留率）——只告警不拦截 =====
          // 摘要丢关键实体（写入目标 / 角色名 / 章节号）时留痕 + 批次卡标注；
          // 不阻断替换：阻断会造成「为了完美而丢更多」（与 B2 可证明性取舍一致）
          const fidelityEntities = collectBatchEntities(batch, {
            characterNames: useCharacterStore.getState().characters.map(c => c.name),
          })
          const fidelity = checkSummaryFidelity(fidelityEntities, summaryWithReceipts)
          fidelityMissingKinds = fidelity.missingKinds
          fidelityWarned = shouldWarnFidelity(fidelity)
          if (fidelityWarned) {
            renderLog('warn', 'Agent', t('ccr.fidelityWarn')
              .replace('{retained}', String(fidelity.retained))
              .replace('{extracted}', String(fidelity.extracted)))
          }

          // ===== B2 可证明性：压缩后重算降幅，无收益则不替换历史 =====
          // "压完即信"是本节的原病：摘要比原文还长时照样替换，等于白丢上下文。
          // ⚠️ 口径必须含回执（评审 I9）：否则"有收益"可能是净增长
          const summaryTokens = estimateTokens(summaryWithReceipts)
          const changeTokens = batchTokens - summaryTokens
          if (changeTokens < effectiveMinChange) {
            compressionSkipped = true
            // B2：跳过必须留痕（spec §3.2，评审 I11）—— renderLog 是 agent-store 唯一的
            // 用户可见通道（落盘 + LogsView 展示）；否则用户不知道上下文已靠硬截断在丢消息
            renderLog('warn', 'Agent', t('ccr.compressionSkipped')
              .replace('{before}', String(batchTokens))
              .replace('{after}', String(summaryTokens)))
            return false
          }

          // ⚠️ 批号必须取**历史最大值 + 1**，不能用 length+1 ——
          // "移除某压缩"会造成数组空洞，length 回落后新批号会与既有批次**撞号**，
          // 而分卷写入是同号覆盖 → 另一批原文被永久销毁（评审 C1）
          const batchNum = Math.max(0, ...(source.compressed ?? []).map(b => b.batch)) + 1
          const nextSummarySection = buildRollingSummarySection({ rollingSummary: summaryWithReceipts }, contextPolicy.m1BudgetTokens)
          const nextSystemPrompt = buildSystem(nextSummarySection)
          if (meter && inputLimits) {
            // 候选必须确实进入提示词，并在本轮的发送历史中节省空间。
            const inputOf = (messages: AgentMessage[]) => historyInput(continuation
              ? messages.filter(message => continuation.sentById.has(message.id)) : messages)
            const nextFixedInput = meter.requiredInput(nextSystemPrompt)
            if (!nextSystemPrompt.includes(nextSummarySection)
              || nextFixedInput + inputOf(rest) >= meter.requiredInput(systemPrompt) + inputOf(source.messages)
              || nextFixedInput + (continuation?.requiredExtraInput ?? 0) > inputLimits.hard) {
              throw new Error(t('ccr.compactionFailed'))
            }
          }

          // 分卷确认落盘且来源仍有效，才把原消息移出会话。
          if (!isSourceCurrent()) throw new Error('compaction-source-changed')
          if (!usesLedger && !await writeBatchOriginal(convId, batchNum, batch)) throw new Error('compaction-original-write-failed')
          if (!isSourceCurrent()) throw new Error('compaction-source-changed')

          const checkpoint = usesLedger ? createCompactionAnchor(batch, rest, source.messages.indexOf(batch[0]), true) : undefined
          const originalData = JSON.stringify(batch)
          const newBatch: CompressedBatch = {
            batch: batchNum,
            original: [],                                   // 不再内联（旧字段保留仅为兼容读取）
            summary: summaryWithReceipts,
            compressedAt: Date.now(),
            originalTokens: batchTokens,
            originalBytes: new TextEncoder().encode(originalData).byteLength,
            // 卡片文案说"已折叠 N 条历史"——原文不再内联，故在此记下条数（评审 I8）
            originalCount: batch.length,
            recoverable: true,
            beforeTokens,
            afterTokens: beforeTokens - changeTokens,
            changeTokens,
            dependencyHash,
            manualCheckpoint: checkpoint,
            compressionTrial,
            pendingExperience: !usesLedger && facts.length
              ? legacyCompactionExperience(convId, computePrefixFingerprint(originalData), facts) : undefined,
            // P1-2：保真检查结果（批次卡标注「可能丢细节」+ 自学习信号源）
            fidelity: { extracted: fidelity.extracted, retained: fidelity.retained, ratio: fidelity.ratio },
          }
          const batches = [...(source.compressed ?? []), newBatch]
          const firstManualCheckpoint = batches.findIndex(item => item.manualCheckpoint !== undefined)
          const countOverLimit = prefs.keepBatches > 0 ? Math.max(0, batches.length - prefs.keepBatches) : 0
          // 恢复手动检查点需要其后的原文，自动清理止于最早的手动检查点。
          // 试点保留可核验的在线分卷，恢复时能展开这条会话的完整原文。
          const pruneCount = usesLedger ? 0 : firstManualCheckpoint < 0 ? countOverLimit : Math.min(firstManualCheckpoint, countOverLimit)
          const retainedBatches = batches.slice(pruneCount)
          const patch = { messages: rest, compressed: retainedBatches, rollingSummary: summaryWithReceipts, rollingSummaryInvalidated: undefined }
          if (checkpoint) {
            if (!await saveLedgerProjection(source, patch, isSourceCurrent, {
              added: { batch: batchNum, messages: batch },
              checkpoint: { id: checkpoint.id, batch: batchNum, summary: summaryWithReceipts, facts },
              clearObservation: true,
              assistantMessageId: assistantMsg.id,
            })) return false
          } else {
            set(state => ({ conversations: state.conversations.map(c =>
              c.id === convId ? { ...c, ...patch, updatedAt: Date.now() } : c) }))
          }
          summarySection = nextSummarySection
          systemPrompt = nextSystemPrompt
          compressionSucceeded = true
          compressionGainRatio = batchTokens > 0 ? changeTokens / batchTokens : undefined
          const persisted = usesLedger ? Promise.resolve(true) : get().persistCurrent(convId)
          if (exp && checkpoint) {
            const verifyOriginal = async () => {
              const original = await readBatchOriginal(convId, batchNum)
              return original !== null && sameCompactionOriginal(exp.frozen, original)
            }
            if (compressionTrial) {
              const trial = compressionTrial
              void verifyOriginal().then(recovered =>
                recordTrialObservation(trial, recovered, recovered)).catch(() => recordTrialObservation(trial, false, false))
            } else if (measurements.length === 1 && exp.choice.strategy === 'baseline-v1') {
              const measurement = measurements[0]
              scheduleShadow = async isCurrent => {
                const recovered = await verifyOriginal()
                const baseline = measuredCompressionOutput(exp, 'baseline-v1', summaryWithReceipts,
                  countDownstream(summaryWithReceipts), measurement, recovered)
                await runCompressionShadow(exp, baseline, countDownstream, () => isCurrent() && getCurrentLocale() === strategyLocale
                  && resolveChatModelId(source) === modelId && (runtime.models.forPurpose('summarize') ?? modelId) === summaryModelId
                  && runtime.models.snapshot().models.find(model => model.id === summaryModelId) === summaryModel,
                onChange => {
                  const chat = useAgentStore.subscribe(onChange)
                  const project = useProjectStore.subscribe(onChange)
                  const models = useLLMStore.subscribe(onChange)
                  return () => { chat(); project(); models() }
                })
              }
            }
          }

          // 用户配置保留上限时，等新归档确认后再释放旧分卷，避免重启读到悬空引用。
          if (pruneCount > 0) {
            if (!await persisted) {
              set(state => ({
                conversations: state.conversations.map(c => c.id === convId && c.compressed === retainedBatches
                  ? { ...c, compressed: batches }
                  : c),
              }))
              renderLog('warn', 'Save:Agent', t('ccr.retentionArchiveFailed'))
            } else if (get().conversations.find(c => c.id === convId)?.compressed === retainedBatches) {
              const dropped = batches.slice(0, pruneCount)
              try {
                await deleteBatchOriginals(convId, dropped.map(b => b.batch))
                renderLog('info', 'Agent', t('ccr.batchesPruned')
                  .replace('{n}', String(dropped.length))
                  .replace('{keep}', String(prefs.keepBatches)))
              } catch (e) {
                renderLog('warn', 'Agent', t('ccr.batchesPruneOriginalsFailed')
                  .replace('{n}', String(dropped.length))
                  .replace('{error}', String(e)))
              }
            }
          }
          return true
        } catch {
          renderLog('warn', 'Agent', t('ccr.compactionFailed'))
          return false
        }
      }
      if (totalHistoryTokens > HISTORY_MAX_TOKENS || requestPlan?.stage === 'compact') {
        let retainedInput = initialHistoryInput
        let retainedTokens = totalHistoryTokens
        const legacyBatch = requestPlan || get().ledgerSessions.has(convId)
          ? undefined : selectCompressionBatch(currentConv.messages, HISTORY_MAX_TOKENS)
        // 下一轮只追加了当前用户和流式占位时，已闭合的前缀仍可复用；预算按本轮重新计算。
        const idleRange = idle && idle.sequence === mySeq - 1 && idle.source === conv && idle.model === chatModel
          && idle.projectIsCurrent() && currentConv.messages.length === conv.messages.length + 2
          && conv.messages.every((message, index) => message === currentConv.messages[index]) ? idle.range : undefined
        const { batch, rest } = legacyBatch
          // 目录未就绪时沿用旧选取范围，本轮用户原文仍留在摘要批次之外。
          ? {
            batch: legacyBatch.batch.filter(m => m.id !== userMsg.id),
            rest: [...legacyBatch.batch.filter(m => m.id === userMsg.id), ...legacyBatch.rest],
          }
          : selectClosedCompactionBatch(currentConv.messages, turn => {
            if (retainedTokens <= HISTORY_MAX_TOKENS
              && (requestPlan?.stage !== 'compact' || retainedInput <= requestPlan.targetHistoryInput)) return false
            retainedInput -= historyInput(turn)
            retainedTokens -= turn.filter(isHistoryMessage).reduce((sum, message) => sum + messageTokens(message), 0)
            return true
          }, idleRange)
        await attemptAutomaticCompaction(currentConv, batch, rest, totalHistoryTokens)
      }

      if (mySeq !== generationSeq || !get().generating) return
      if (get().ledgerSessions.get(convId)?.pending) throw new Error(t('cmd.ledgerPending'))
      if (!projectSource.isCurrent()) throw new Error(t('error.requestCancelled'))
      // 重新计量实际发送的摘要和剩余历史。只裁剪可安全省略的发送副本，原文留在归档。
      const afterCompress = get().conversations.find(c => c.id === convId)!
      const candidateMessages = afterCompress.messages.filter(isHistoryMessage)
      const panelHistoryTokens = candidateMessages.reduce((sum, m) => sum + messageTokens(m), 0)
      let historyTokens = panelHistoryTokens
      let sent = candidateMessages
      let remainingInput = historyInput(candidateMessages)
      let sendPlan = planFirstRequest(remainingInput)
      if (sendPlan && (remainingInput > sendPlan.availableHistoryInput || sendPlan.stage === 'blocked')
        && useAutomaticRecall && (retrievedContext || systemSegments.autoRecall)) {
        useAutomaticRecall = false
        systemPrompt = buildSystem(summarySection)
        sendPlan = planFirstRequest(remainingInput)
      }
      if (sendPlan) {
        if (sendPlan.stage === 'blocked') throw new Error(t('error.llmContextBudgetExceeded'))
        const limit = sendPlan.availableHistoryInput
        if (remainingInput > limit || historyTokens > HISTORY_MAX_TOKENS) {
          const { rest } = selectClosedCompactionBatch(afterCompress.messages, turn => {
            if (remainingInput <= limit && historyTokens <= HISTORY_MAX_TOKENS) return false
            // 写入回执和未知工具可能影响任务续跑，缺少成功压缩时不能从请求中悄悄省掉。
            if (turn.some(message => message.artifacts?.length
              || message.toolCalls?.some(call => runtime.tools.get(call.toolName)?.isReadOnly !== true))) return false
            remainingInput -= historyInput(turn)
            historyTokens -= turn.filter(isHistoryMessage).reduce((sum, m) => sum + messageTokens(m), 0)
            return true
          })
          sent = rest.filter(isHistoryMessage)
        }
        if (remainingInput > limit) throw new Error(t('error.llmContextBudgetExceeded'))
      } else {
        // 模型目录尚未载入时兼容旧历史设置，出网仍由主进程按实际模型校验。
        let first = candidateMessages.length
        historyTokens = 0
        while (first > 0 && historyTokens + messageTokens(candidateMessages[first - 1]) <= HISTORY_MAX_TOKENS) {
          historyTokens += messageTokens(candidateMessages[--first])
        }
        sent = candidateMessages.slice(first)
      }
      const historyMessages = sent.map(historyPayload)

      // ===== P0-2：硬截断兜底必须留痕 =====
      // 真正丢消息的一步此前是**静默的**：压缩失败 / 无收益跳过 / 压缩不足以降到预算下三种
      // 情形下，用户都不知道这轮少了几条历史（消息未删除，只是未发送；日志给出条数与 token 量）
      const droppedMessages = candidateMessages.length - historyMessages.length
      if (droppedMessages > 0) {
        renderLog('warn', 'Agent', t('ccr.historyTruncated')
          .replace('{n}', String(droppedMessages))
          .replace('{tokens}', String(panelHistoryTokens - historyTokens)))
      }

      // 固定规则只学习本轮已发生的事件，采用主进程中的最新开关和计数。
      const recordCompressionOutcome = () => {
        if (!learning.enabled || mySeq !== generationSeq || (!compressionAttempted && droppedMessages === 0)) return
        void ipc.invoke('config:observe-compression', { kind: 'outcome', value: {
          attempted: compressionAttempted,
          skipped: compressionSkipped,
          success: compressionSucceeded,
          gainRatio: compressionGainRatio,
          missingKinds: fidelityMissingKinds,
          fidelityWarned,
          truncationDropped: droppedMessages,
        } }).then(events => {
          for (const event of events) renderLog('info', 'Agent', event.message)
        }).catch(() => {
          console.warn('[Agent] 固定压缩规则写入失败')
        })
      }

      // 记录裁剪前后的本地历史估算。厂商回报在请求结束后单独记录。
      // 前缀比较在此**只读**——真实更新在 generateFn 首调时（避免未真正发出请求也改写基线）；
      // 无上轮基线（首轮）时不带 prefix，面板不渲染该行。仅内存态，历史变更/切会话时清空。
      set({
        sendObservations: {
          [convId]: {
            historySentTokens: historyTokens,
            panelHistoryTokens,
            prefix: peekPrefixChange(systemPrompt),
            at: Date.now(),
          },
        },
      })

      // LLM 生成函数（流式调用：实时推送文本 + 底层可取消 + 真实 usage）
      // 返回 Promise<string> 完整文本供 ReAct 循环解析 tool_call
      const generateFn = async (
        messages: LLMMessage[],
        mid: string,
        onChunk?: (chunk: string) => void,
      ): Promise<string> => {
        const startTime = Date.now()
        let streamRequestId: string | null = null
        let usage: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number } | undefined

        try {
          let streamHadText = false
          let text = await new Promise<string>((resolve, reject) => {
            useLLMStore.getState().generateStream(
              messages,
              {
                onChunk: (chunk) => {
                  if (chunk.trim()) streamHadText = true
                  onChunk?.(chunk)
                },
                onDone: (fullText, u) => {
                  usage = u
                  resolve(fullText)
                },
                onError: (error, code) => reject(llmRequestError(error, code)),
              },
              mid,
              { priority: 12 }, // Agent 任务优先于批量任务
            ).then((requestId) => {
              streamRequestId = requestId
              activeStreamRequestId = requestId
            }).catch((error) => reject(error))
          })

          // 兼容少数 OpenAI-compatible 模型：流式通道成功但 visible content 为空。
          // 同一模型降级到非流式一次，避免 UI 只剩用户消息。
          if (!text.trim() && !streamHadText) {
            const fallback = await ipc.invoke('llm:generate', {
              modelId: mid,
              messages,
              priority: 12,
            })
            if (fallback.success && fallback.content?.trim()) {
              text = fallback.content
              usage = fallback.usage
              onChunk?.(fallback.content)
            } else {
              throw llmRequestError(fallback.error || t('engine.emptyResponse'), fallback.code)
            }
          }

          // 记录 LLM 调用日志（流式 usage 真实统计 + 缓存命中费用真实化）
          const model = llmStore.models.find(m => m.id === mid)
          const duration = Date.now() - startTime
          const promptTokens = usage?.promptTokens
          if (promptTokens !== undefined && Number.isSafeInteger(promptTokens) && promptTokens > 0
              && mySeq === generationSeq && get().activeConversationId === convId && projectSource.isCurrent()) {
            // 工具续行可能已清空旧历史估算，此时仍可显示该次请求的完整厂商输入。
            const cached = usage?.cachedTokens
            const cachedTokens = cached !== undefined && Number.isSafeInteger(cached) && cached > 0 && cached <= promptTokens
              ? cached : undefined
            set(state => ({ sendObservations: { ...state.sendObservations, [convId]: {
              ...state.sendObservations[convId], at: state.sendObservations[convId]?.at ?? Date.now(),
              providerInput: { modelId: mid, promptTokens, cachedTokens },
            } } }))
          }

          // 前缀记账（B 档第二轮 B4）：只对 system 段取指纹 —— 含 history/user 会每轮必变
          const prefixFingerprint = computePrefixFingerprint(systemPrompt)
          const prefixCompare = peekPrefixChange(systemPrompt)
          const priorCachedTokens = getLastCachedTokens()
          if (prefixCompare && prefixCompare.changed && priorCachedTokens > 0) {
            renderLog('warn', 'Agent', `前缀变化（与上轮共享 ${prefixCompare.sharedChars} 字符）→ 本轮缓存命中归零`)
          }
          updatePrefixBaseline(systemPrompt, usage?.cachedTokens ?? 0)

          try {
            const cost = usage && model
              ? calculateCost(model, usage.promptTokens, usage.completionTokens, (usage.cachedTokens ?? 0) > 0).totalCost
              : 0
            await (window as unknown as { novelforgeAPI: { invoke: (ch: string, ...args: unknown[]) => Promise<unknown> } }).novelforgeAPI.invoke('db:log-llm-call', {
              model_id: mid,
              model_name: model?.name ?? model?.modelName ?? '',
              purpose: 'agent',
              prompt_tokens: usage?.promptTokens ?? 0,
              completion_tokens: usage?.completionTokens ?? 0,
              total_tokens: usage?.totalTokens ?? 0,
              cached_tokens: usage?.cachedTokens ?? 0,
              duration_ms: duration,
              success: 1,
              error_message: '',
              cost,
              prefix_fingerprint: prefixFingerprint,           // B 档第二轮 B4：前缀记账
              prefix_shared_chars: prefixCompare?.changed ? prefixCompare.sharedChars : 0,
            })
          } catch { /* 日志失败不影响主流程 */ }

          return text
        } catch (error) {
          // 记录失败日志
          const model = llmStore.models.find(m => m.id === mid)
          try {
            await (window as unknown as { novelforgeAPI: { invoke: (ch: string, ...args: unknown[]) => Promise<unknown> } }).novelforgeAPI.invoke('db:log-llm-call', {
              model_id: mid,
              model_name: model?.name ?? model?.modelName ?? '',
              purpose: 'agent',
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
              cached_tokens: 0,
              duration_ms: Date.now() - startTime,
              success: 0,
              error_message: String(error),
            })
          } catch { /* 日志失败不影响主流程 */ }
          throw error
        } finally {
          if (activeStreamRequestId === streamRequestId) {
            activeStreamRequestId = null
          }
        }
      }

      // AbortController 用于取消（P1-7: 提升到模块级变量以便 cancelGeneration 访问）
      const abortController = new AbortController()
      activeAbortController = abortController
      set({ activeRequestId: assistantMsg.id })

      // 引擎依赖注入（P0-1 写盘引用）：真实 IPC 实现；失败回退由引擎降级（截断注入）。
      // 走 ipc.invoke（带 30s 超时，同 fs:agent-archive-* 调用惯例）——裸 window.novelforgeAPI.invoke
      // 无超时保护，写盘挂起会让 ReAct 循环该轮永卡；超时 reject → catch → {success:false} → 引擎降级
      const agentDeps: AgentEngineDeps = {
        runtime: { ...runtime, resultConversationId: convId, workflowTurnId: `${convId}:${userMsg.id}` },
        isCurrent: () => projectSource.isCurrent() && generationSeq === mySeq && get().activeConversationId === convId,
        compactHistory: meter && inputLimits ? async ({ actualExtraInput, projectedExtraInput, requiredExtraInput }) => {
          if (get().activeConversationId !== convId || mySeq !== generationSeq || !projectSource.isCurrent()) return null
          flushChunkBuffer()
          const source = get().conversations.find(conversation => conversation.id === convId)
          if (!source) return null

          const previousPrompt = systemPrompt
          let retainedInput = historyInput(sent)
          // 先计算移除自动召回后的容量，可用已归档历史再决定是否需要摘要。
          if (useAutomaticRecall && (retrievedContext || systemSegments.autoRecall)
            && meter.requiredInput(systemPrompt) + actualExtraInput + retainedInput > inputLimits.hard) {
            useAutomaticRecall = false
            systemPrompt = buildSystem(summarySection)
          }
          const fixedInput = meter.requiredInput(systemPrompt)
          const baseInput = fixedInput + retainedInput
          if (!compressionAttempted && fixedInput + requiredExtraInput <= inputLimits.hard && needsAutomaticCompaction(
            baseInput + actualExtraInput, baseInput + projectedExtraInput, inputLimits.preferred, inputLimits.hard,
          )) {
            const projectedPlan = planAutomaticCompaction(
              fixedInput + Math.max(actualExtraInput, projectedExtraInput), retainedInput, inputLimits.preferred, inputLimits.hard,
            )
            const sentById = new Map(sent.map((message, index) => [message.id, historyMessages[index]]))
            const { batch, rest } = selectClosedCompactionBatch(source.messages, turn => {
              if (retainedInput <= projectedPlan.targetHistoryInput) return false
              retainedInput -= historyInput(turn.filter(message => sentById.has(message.id)))
              return true
            })
            const beforeTokens = source.messages.filter(isHistoryMessage).reduce((sum, message) => sum + messageTokens(message), 0)
            if (await attemptAutomaticCompaction(source, batch, rest, beforeTokens, { sentById, requiredExtraInput })) {
              // 仅移除本次归档原文在引擎历史中的引用，不重新运行当前工具。
              const archivedHistory = batch.flatMap(message => {
                const original = sentById.get(message.id)
                return original ? [original] : []
              })
              return { systemPrompt, archivedHistory }
            }
            if (get().ledgerSessions.get(convId)?.pending) throw new Error(t('cmd.ledgerPending'))
          }
          return systemPrompt === previousPrompt ? null : { systemPrompt, archivedHistory: [] }
        } : undefined,
        writeResult: async (content) => {
          try {
            if (mySeq !== generationSeq || !projectSource.isCurrent()) return { success: false }
            return await ipc.invoke('fs:agent-result-write', content, convId, projectSource.project?.path ?? null)
          } catch {
            return { success: false, error: 'fs:agent-result-write unavailable' }
          }
        },
      }

      // 启动 ReAct 循环（使用预取增强后的用户消息）
      // 分块缓冲：减少 React re-render 次数
      // 纯时间驱动（间隔硬约束）：流式 chunk 大小不受控（快模型单片可 >200 字符），
      // 按大小立即 flush 会绕过时间间隔 → 高频 setState 阻塞主线程（同 workflow-store 教训）
      let chunkBuffer = ''
      let lastFlushTime = 0 // 0 = 首块立即 flush，首帧无延迟
      const FLUSH_INTERVAL_MS = 50

      const flushChunkBuffer = () => {
        if (!chunkBuffer) return
        updateAssistantMsg(m => ({
          ...m,
          content: m.content + chunkBuffer,
        }))
        chunkBuffer = ''
        lastFlushTime = Date.now()
      }

      const unsubscribeProject = useProjectStore.subscribe(() => {
        if (!projectSource.isCurrent()) abortController.abort()
      })
      runningTurn = { conversation: convId, turn }
      await runAgentLoop(
        systemPrompt,
        historyMessages,
        enrichedUserMessage,
        modelId,
        generateFn,
        {
          onTextChunk: (chunk) => {
            // 清理所有形式的 tool_call/tool_result 标签（完整对 + 孤立片段）
            const withoutToolTags = chunk
              .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
              .replace(/<\/?tool_call>/g, '')
              .replace(/<\/?tool_result[^>]*>/g, '')
            // 原生 DSML 工具标记同属协议残片（无 DSML 时逐字原样返回）
            const cleaned = stripDsmlMarkup(withoutToolTags).trim()
            if (!cleaned) return
            chunkBuffer += cleaned
            // 仅时间驱动：两次 flush 之间强制 ≥50ms，大小不再立即触发
            if (Date.now() - lastFlushTime >= FLUSH_INTERVAL_MS) {
              flushChunkBuffer()
            }
          },
          onToolCallStart: (toolCall) => {
            if (mySeq !== generationSeq || !projectSource.isCurrent()) return
            // 需确认的工具会收到两次 start（waiting_confirm + running），已存在则更新而非重复追加
            updateAssistantMsg(m => {
              const existing = m.toolCalls ?? []
              const idx = existing.findIndex(tc => tc.id === toolCall.id)
              return {
                ...m,
                toolCalls: idx >= 0
                  ? existing.map(tc => tc.id === toolCall.id ? toolCall : tc)
                  : [...existing, toolCall],
              }
            })
          },
          onToolCallComplete: (toolCall) => {
            if (mySeq !== generationSeq || !projectSource.isCurrent()) return
            updateAssistantMsg(m => ({
              ...m,
              toolCalls: (m.toolCalls ?? []).map(tc =>
                tc.id === toolCall.id ? toolCall : tc
              ),
            }))
            if (get().ledgerSessions.has(convId)) void get().persistCurrent(convId)
          },
          onToolResultReference: (toolCall) => {
            if (mySeq !== generationSeq || !projectSource.isCurrent()) return
            updateAssistantMsg(m => ({
              ...m,
              toolCalls: (m.toolCalls ?? []).map(call => call.id === toolCall.id ? toolCall : call),
            }))
            // 模型续行期间亦写入引用，恢复半途终止的会话时仍可找到结果。
            void get().persistCurrent(convId)
          },
          onToolCallConfirmRequired: async (toolCall) => {
            // 在审批或放行有副作用的工具前，确认所属会话仍可保存回执。
            if (get().ledgerSessions.has(convId) && !await get().persistCurrent(convId)) return false
            // ===== A 档审批策略层：危险硬拒绝 / workspace 规则命中 → 不打扰用户 =====
            const projectPath = projectSource.project?.path ?? null
            const rules = projectPath ? await loadApprovalRules(projectPath) : []
            if (abortController.signal.aborted || !projectSource.isCurrent()) return false
            const tool = runtime.tools.get(toolCall.toolName)
            const args = (toolCall.arguments ?? {}) as Record<string, unknown>
            const decision = evaluateApproval({
              projectPath,
              toolName: toolCall.toolName,
              args,
              descriptor: {
                requiresConfirmation: tool?.requiresConfirmation ?? true,
                isReadOnly: tool?.isReadOnly ?? false,
                isDestructive: tool?.isDestructive ?? false,
              },
              source: toolCall.toolName.startsWith('mcp__') ? 'mcp'
                : toolCall.toolName.startsWith('skill__') ? 'skill' : 'builtin',
              rules,
            })
            // 硬拒绝：走既有「拒绝」语义（error observation 回注，模型可换方案）
            if (decision.action === 'deny') return false
            // 规则命中 / 只读：等价用户已批准，直接放行
            if (decision.action === 'allow') return true

            // 返回 Promise，等待用户通过 resolveToolConfirmation 响应
            return new Promise<boolean>((resolve) => {
              if (abortController.signal.aborted || !projectSource.isCurrent()) { resolve(false); return }
              const waiting = { ...toolCall, status: 'waiting_confirm' as const, approval: decision }
              const pending = { conversationId: convId, toolCall: waiting, isCurrent: projectSource.isCurrent }
              const finish = (confirmed: boolean) => {
                abortController.signal.removeEventListener('abort', abort)
                pendingConfirmations.delete(toolCall.id)
                if (get().pendingToolApproval === pending) set({ pendingToolApproval: null })
                resolve(confirmed)
              }
              const abort = () => finish(false)
              abortController.signal.addEventListener('abort', abort, { once: true })
              pendingConfirmations.set(toolCall.id, { resolve: finish, decision, projectPath, args, isCurrent: projectSource.isCurrent })
              updateAssistantMsg(m => ({
                ...m,
                toolCalls: (m.toolCalls ?? []).map(tc => tc.id === waiting.id ? waiting : tc),
              }))
              set({ pendingToolApproval: pending })
            })
          },
          // 进度接线（约束③）：引擎每轮都发 onProgress，此前无人接 → 数据被丢弃。
          // ⚠️ 必须与 onDone 同款 seq 守卫（见 :423 generationSeq 注释）：取消后立即发新消息时，
          //    旧请求的晚到 progress 不得覆盖新请求的进度。
          onProgress: (p) => {
            if (mySeq !== generationSeq) return
            set({ agentProgress: p })
          },
          onLateWrite: (id, result) => {
            if (!projectSource.isCurrent()) return
            // 回退或切项目后不得把旧回执挂到另一条消息。成功只核销单项，整轮仍待复核。
            const current = get().conversations.find(c => c.id === convId)?.messages.find(m => m.id === assistantMsg.id)
            const pending = current?.turn
            if (pending?.reason !== 'checkWrite' || pending.operation !== id || pending.requestId !== turn.requestId) return
            updateAssistantMsg(m => ({
              ...m,
              turn: { ...pending, operation: undefined, reason: result.success ? 'paused' : 'toolError',
                successful: pending.successful + Number(result.success), failed: Math.max(0, pending.failed - Number(result.success)),
                evidence: result.success ? [...pending.evidence, id] : pending.evidence },
              toolCalls: m.toolCalls?.map(call => call.id === id ? { ...call, uncertainWrite: false,
                status: result.success ? 'completed' : 'failed', error: result.error, result: result.content.slice(0, 800) } : call),
              artifacts: [...(m.artifacts ?? []), ...(result.artifacts ?? [])],
            }))
            void get().persistCurrent(convId)
          },
          onCheckpoint: async receipt => {
            if (get().activeConversationId !== convId) return false
            if (mySeq !== generationSeq || !projectSource.isCurrent()) return false
            flushChunkBuffer()
            updateAssistantMsg(m => ({ ...m, turn: snapshot(receipt) }))
            return get().persistCurrent(convId)
          },
          onTurn: receipt => {
            if (mySeq !== generationSeq || !projectSource.isCurrent()) return
            updateAssistantMsg(m => ({ ...m, turn: snapshot(receipt) }))
          },
          onDone: (fullText, toolCalls, artifacts) => {
            // 旧请求晚到（取消后已发新消息）：忽略，避免覆盖新请求的 generating 状态
            if (mySeq !== generationSeq) return
            if (!projectSource.isCurrent() && get().ledgerSessions.has(convId)) {
              updateAssistantMsg(m => ({ ...m, streaming: false, error: { message: t('error.requestCancelled') } }))
              set({ generating: false, activeRequestId: null })
              return
            }
            // 刷新任何残留的缓冲区
            flushChunkBuffer()
            // 最终文本全量清洗，去除所有形式的 tool_call / tool_result 标签
            const withoutToolTags = fullText
              .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
              .replace(/<tool_result[\s\S]*?<\/tool_result>/g, '')
              .replace(/<\/?tool_call>/g, '')
              .replace(/<\/?tool_result[^>]*>/g, '')
            // 原生 DSML 工具标记同属协议残片（无 DSML 时逐字原样返回）
            const cleanedText = stripDsmlMarkup(withoutToolTags)
              .replace(/\n{3,}/g, '\n\n')
              .trim()
            updateAssistantMsg(m => ({
              ...m,
              content: cleanedText,
              streaming: false,
              toolCalls,
              artifacts: artifacts.length > 0 ? artifacts : undefined,
            }))
            set(state => ({
              generating: false,
              activeRequestId: null,
              conversations: state.conversations.map(c =>
                c.id === convId ? { ...c, updatedAt: Date.now() } : c
              ),
            }))
            // 最终状态确认保存后，在空闲阶段只准备闭合范围；当前轮不追加摘要请求。
            const persisted = get().persistCurrent(convId)
            if (chatModel && get().ledgerSessions.has(convId) && typeof requestIdleCallback === 'function') {
              const source = get().getActiveConversation()
              const isCurrent = () => source?.id === convId && get().getActiveConversation() === source
                && !get().generating && mySeq === generationSeq && projectSource.isCurrent()
                && resolveChatModelId(source) === modelId && useLLMStore.getState().models.find(model => model.id === modelId) === chatModel
              void persisted.then(saved => {
                if (!saved || !source || !isCurrent()) return
                requestIdleCallback(() => {
                  if (!isCurrent()) return
                  const trial = scheduleShadow
                  scheduleShadow = undefined
                  if (trial && navigator.onLine) void trial(isCurrent).catch(() => { /* 试验失败保留基线 */ })
                  const phase = planFirstRequest(historyInput(source.messages))?.stage
                  if (phase !== 'prepare' && phase !== 'compact') return
                  const range = planClosedCompactionRange(source.messages)
                  if (range.ends.length) idleCompaction = { sequence: mySeq, model: chatModel, source, projectIsCurrent: projectSource.isCurrent, range }
                })
              })
            }
          },
          onError: (error) => {
            if (mySeq !== generationSeq) return
            updateAssistantMsg(m => ({
              ...m,
              content: '',
              streaming: false,
              error: { message: error },
            }))
            set({ generating: false, activeRequestId: null })
            if (projectSource.isCurrent() && get().ledgerSessions.has(convId)) void get().persistCurrent(convId)
          },
        },
        abortController.signal,
        // options：模型上下文窗口 + 百分比预算（线③ 后续）；W1 批 2：百分比与上限均按档位策略，
        // 用户显式配置优先。⚠️ 取 contextWindow 而非 maxTokens —— 前者是「输入+输出总容量」
        {
          turn, goal: previous?.goal ?? (writingPrompt ? 'answer' : requestedGoal(content)),
          userImages: userMsg.images,
          modelContextWindow: chatModel?.contextWindow,
          budgetPercent: prefs.budgetPercent,
          maxMessageBudgetTokens: contextPolicy.historyCeilingTokens,
          initialRequestBudgeted: Boolean(inputLimits),
          textInputBudget: chatModel && inputLimits
            ? { protocol: chatModel.protocol, limit: inputLimits.hard, preferred: inputLimits.preferred }
            : undefined,
          // W4（批 3）：仅弱档开启未完成自检（每会话至多一次；强/标准档自己做得到）
          unfinishedCheck: contextPolicy.unfinishedCheck,
          allowedTools,
        },
        agentDeps,
      ).finally(() => {
        if (runningTurn?.turn === turn) runningTurn = undefined
        unsubscribeProject()
        recordCompressionOutcome()
      })
    } catch (error) {
      if (mySeq !== generationSeq) return
      updateAssistantMsg(m => ({
        ...m,
        content: '',
        streaming: false,
        error: { message: String(error) },
      }))
      set({ generating: false, activeRequestId: null })
      if (projectSource.isCurrent() && get().ledgerSessions.has(convId)) void get().persistCurrent(convId)
    }
  },

  handleWritingIntent: async (intent, rawContent) => {
    const conv = get().getActiveConversation()
    if (!conv) return { status: 'none' }

    // ⚠️ P0-4 修订：**用户消息不得在此重复 append**——原实现「这里 append 原文 + character 分支 append
    //    增强 + 主流程再 append 原文」= 用户原文 2 次 + 增强 1 次，三重复；
    //    D5 例外补充：澄清路径在本函数内先 append 用户原文转录（下方守卫块）再 return handled——
    //    主流程直接 return 不再 append，每轮用户输入仍恰好 1 次（「恰 1 次」合同未变）
    const appendMsg = (msg: AgentMessage) => {
      set(state => ({
        conversations: state.conversations.map(c =>
          c.id === conv.id ? { ...c, messages: [...c.messages, msg], updatedAt: Date.now() } : c
        ),
      }))
      get().persistCurrent(conv.id)
    }

    // ⚠️ D5 修订（转录形态）：澄清路径 append 用户原文 1 次——P0-4 修复后主流程在 handled 时
    //    直接 return，用户原文曾零出现（对话断链、标题停「新对话」、CCR batch 无原文、fork 无源节点）。
    //    防三重复接线：仅 ambiguous 在此 append；character 由主流程 append 增强形态（恰 1 次）；
    //    强命中直出已随方案 B（2026-10-02）退场——那些输入落 ReAct，由主流程正常 append 原文。
    if (intent.kind === 'ambiguous') {
      const userMsg: AgentMessage = { id: genId(), role: 'user', content: rawContent, createdAt: Date.now() }
      set(state => ({
        conversations: state.conversations.map(c =>
          c.id === conv.id
            ? {
                ...c,
                // 首条用户消息标题合同（与主流程 :471 的 generateTitle 一致）：补齐澄清会话「新对话」不可区分缺陷
                title: c.messages.length === 0 ? generateTitle(rawContent) : c.title,
                messages: [...c.messages, userMsg],
                updatedAt: Date.now(),
              }
            : c
        ),
      }))
      get().persistCurrent(conv.id)
    }

    switch (intent.kind) {
      // 方案 B（2026-10-02）：本地直出退场——不再启动任何工作流。
      // 全部自然语言交 ReAct，由模型经 start_workflow 工具（requiresConfirmation + A 档审批）→ 确认 → 执行；
      // 判据收敛为两套：/ 命令与模型。意图解析保留（供澄清/增强与未来复用），执行已退役。
      case 'chapter_creation':
      case 'refine':
      case 'architecture':
        return { status: 'none' }
      case 'character': {
        // v1：角色无现成工作流 → 参数提取 + 增强内容返回主流程（P0-4：不 append 任何消息，
        // 主流程在 userMsg 构建时替换 content——用户历史中为增强后的完整请求，原文仅出现 1 次）
        const op = intent.action === 'create' ? t('agent.intentCharCreate') : t('agent.intentCharUpdate')
        return { status: 'none', enhancedContent: `${op}：${intent.name}\n\n${rawContent}` }
      }
      case 'ambiguous':
        // 评审修复（M2）：按 hint 映射澄清文案——hint='chapter'（「帮我写」等缺章号写稿祈使）用
        // intentClarifyChapter（此前该键不可达，用户收到通用模糊句）；character 与其他 hint 用通用澄清
        appendMsg({
          id: genId(), role: 'assistant',
          content: intent.hint === 'character'
            ? t('agent.intentClarifyGeneric')
            : intent.hint === 'chapter'
              ? t('agent.intentClarifyChapter')
              : t('agent.intentClarifyGeneric'),
          createdAt: Date.now(),
        })
        return { status: 'handled' }
      case 'none':
        return { status: 'none' }
    }
  },

  cancelGeneration: async () => {
    ++generationSeq
    runningTurn = undefined
    const cancelledLedgerIds = get().conversations.filter(conv => get().ledgerSessions.has(conv.id)
      && conv.messages.some(message => message.streaming)).map(conv => conv.id)
    // 触发 AbortSignal，使 ReAct 循环中止（下一轮检查）
    if (activeAbortController) {
      activeAbortController.abort()
      activeAbortController = null
    }
    // C 档第二轮：父取消 → 连带中止所有运行中的子 agent（signal + 飞行请求一起收）
    for (const controller of activeSubAgents.values()) controller.abort()
    for (const ids of activeSubAgentRequests.values()) {
      for (const id of ids) void useLLMStore.getState().cancelGeneration(id)
    }
    pendingSubAgent.resolve?.(false)   // 卡在审批卡上的子 agent 一并收尾（否则悬挂到超时）

    // 真实取消底层流式请求（旧实现传 assistantMsg.id 给 llm:cancel 无效，底层 API 会跑完）
    if (activeStreamRequestId) {
      await useLLMStore.getState().cancelGeneration(activeStreamRequestId)
      activeStreamRequestId = null
    }

    // 清理所有等待确认的 Promise，防止内存泄漏
    for (const [, pending] of pendingConfirmations) {
      pending.resolve(false) // 取消时默认拒绝
    }
    pendingConfirmations.clear()

    // 找到正在 streaming 的消息，关闭其状态
    set(state => ({
      generating: false,
      activeRequestId: null,
      conversations: state.conversations.map(c => ({
        ...c,
        messages: c.messages.map(m =>
          m.streaming ? { ...m, streaming: false, turn: m.turn && { ...m.turn, reason: m.turn.reason === 'checkWrite' ? 'checkWrite' : 'cancelled' }, content: m.content + '\n\n_' + t('agent.stoppedGenerating') + '_' } : m
        ),
      })),
    }))
    for (const id of cancelledLedgerIds) void get().persistCurrent(id)
  },

  runSubAgentTask: async ({ description, prompt, tools }) => {
    const conv = get().getActiveConversation()
    if (!conv) return { text: t('subagent.noActiveConversation'), ok: false }
    const runtime = getAgentRuntimePorts()
    const allowed = resolveSubAgentTools(tools, runtime.tools)
    const taskId = computeSubAgentTaskRef(conv.id, description, allowed)
    // 顺序执行（spec §1.2）：M3 通过 isConcurrencySafe:false 将 task 排除并发批；
    // 这里仍防御来自其他调用方的重入 —— 同指纹的会互相覆盖快照、
    // 先完成的会把后者从 activeSubAgents 删掉（取消失灵）；异指纹的会让单槽审批卡互相覆盖
    // （第二张卡被第一张的超时清掉 = 再也无法批准）。故此处单飞。
    if (activeSubAgents.has(taskId)) {
      return { text: t('subagent.duplicateRunning').replace('{id}', taskId), ok: false }
    }
    if (activeSubAgents.size > 0) {
      return { text: t('subagent.anotherRunning'), ok: false }
    }
    // 幂等（spec §3.8）：同会话同描述同工具集 = 同一子任务
    const existing = (conv.subSessions ?? []).find(s => s.taskId === taskId)
    if (existing) {
      return {
        text: `${formatSubAgentResult(existing)}\n\n${t('subagent.idempotentHint').replace('{id}', existing.id)}`,
        ok: existing.status === 'completed',
      }
    }
    const modelId = conv.modelId ?? useLLMStore.getState().defaultModelId ?? undefined
    if (!modelId) return { text: t('subagent.noModel'), ok: false }

    const task: SubAgentTask = { taskId, description, prompt: prompt || description, allowedTools: allowed, modelId }
    const controller = new AbortController()
    const projectSource = captureAgentProject(runtime)
    const unsubscribeProject = useProjectStore.subscribe(() => {
      if (!projectSource.isCurrent()) controller.abort()
    })
    activeSubAgents.set(taskId, controller)
    // 该子 agent 飞行中的流式请求 id（取消时一并 llm:cancel，否则 signal abort 只作用于轮次之间）
    const requestIds = new Set<string>()
    activeSubAgentRequests.set(taskId, requestIds)
    const unlink = linkParentAbort(controller)

    // 50ms 缓冲写回（与父的 chunkBuffer 同口径：避免每个 chunk 一次 setState 阻塞主线程）
    let pending: SubAgentSession | null = null
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const flush = (): void => {
      flushTimer = null
      const s = pending
      pending = null
      if (!s) return
      const snapshot = JSON.parse(JSON.stringify(s)) as SubAgentSession   // 防后续 mutate 影响已落盘快照
      set(state => ({
        conversations: state.conversations.map(c => (c.id === conv.id
          ? { ...c, subSessions: [snapshot, ...(c.subSessions ?? []).filter(x => x.id !== snapshot.id)].slice(0, MAX_SUB_SESSIONS) }
          : c)),
      }))
    }
    try {
      const turn = runningTurn?.conversation === conv.id ? runningTurn.turn : undefined
      const session = await runSubAgent(task, {
        runtime, turn,
        isCurrent: projectSource.isCurrent,
        generate: (messages, modelId, onChunk, onRequestId) =>
          generateForSubAgent(messages, modelId, onChunk, (id) => {
            requestIds.add(id)
            onRequestId?.(id)
          }),
        buildPrompt: task => buildSubAgentPrompt(task, runtime, turn?.width),
        confirm: (tc) => get().requestSubAgentConfirmation(taskId, description, tc, controller.signal, runtime),
        signal: controller.signal,
        onUpdate: (s) => {
          pending = s
          if (!flushTimer) flushTimer = setTimeout(flush, 50)
        },
        // 子 agent 进度：只进 subAgentProgress（UI），**不进 session**（session 整体落盘）
        onProgress: (p) => get().setSubAgentProgress(taskId, p),
      })
      pending = session
      flush()
      get().persistCurrent(conv.id)
      // 失败/取消 → 工具侧如实报失败（spec §3.6：success:false + 原因）；结论与回放线索仍在文本里
      return {
        text: formatSubAgentResult(session),
        ok: session.status === 'completed',
        artifacts: session.artifacts,   // spec §3.6：产物并入父消息（父能看到子 agent 改过哪些文件）
      }
    } finally {
      unsubscribeProject()
      if (flushTimer) clearTimeout(flushTimer)
      activeSubAgents.delete(taskId)
      activeSubAgentRequests.delete(taskId)
      unlink()
    }
  },

  cancelSubAgent: (sessionId) => {
    activeSubAgents.get(sessionId)?.abort()
    // 中止飞行中的流式请求（signal 只作用于轮次之间，请求本身要 llm:cancel）
    const ids = activeSubAgentRequests.get(sessionId)
    if (ids) for (const id of ids) void useLLMStore.getState().cancelGeneration(id)
  },

  /** 子 agent 进度写入（仅 UI；不落盘——见 subAgentProgress 字段注释） */
  setSubAgentProgress: (taskId, progress) => {
    set(state => ({ subAgentProgress: { ...state.subAgentProgress, [taskId]: progress } }))
  },

  replaySubAgent: (sessionId) => {
    const s = (get().getActiveConversation()?.subSessions ?? []).find(x => x.id === sessionId)
    return s ? formatSubAgentTranscript(s) : null
  },

  listSubAgents: () => (get().getActiveConversation()?.subSessions ?? [])
    .map(s => `${s.id}（${s.description}）`).join('、'),

  requestSubAgentConfirmation: async (sessionId, description, toolCall, signal, runtime = getAgentRuntimePorts()) => {
    const source = captureAgentProject(runtime)
    const projectPath = source.project?.path ?? null
    const tool = runtime.tools.get(toolCall.toolName)
    const args = (toolCall.arguments ?? {}) as Record<string, unknown>
    const rules = projectPath ? await loadApprovalRules(projectPath) : []
    // 评审 M1：读规则期间被取消（signal 已 abort）→ 立即拒绝，别再挂卡
    // （abort 事件不会再触发，挂上的卡没人能批准，会悬到 120s 超时）
    if (signal?.aborted || !source.isCurrent()) return false
    // 与父同一条决策链（A 档）：critical 硬拒绝 / 只读直跑 / 规则命中放行 / 其余 → 转人工
    const decision = evaluateApproval({
      projectPath,
      toolName: toolCall.toolName,
      args,
      descriptor: {
        requiresConfirmation: tool?.requiresConfirmation ?? true,
        isReadOnly: tool?.isReadOnly ?? false,
        isDestructive: tool?.isDestructive ?? false,
      },
      source: toolCall.toolName.startsWith('mcp__') ? 'mcp'
        : toolCall.toolName.startsWith('skill__') ? 'skill' : 'builtin',
      rules,
    })
    if (decision.action === 'deny') return false
    if (decision.action === 'allow') return true
    // 未覆盖的写操作 → 父方审批卡（**无「始终允许」**：委派路径不写 workspace 规则，
    // 否则子 agent 的批准会放大用户的常驻授权；批准只对本次调用有效）
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (allow: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        pendingSubAgent.resolve = null
        set({ pendingSubAgentConfirmation: null })
        resolve(allow)
      }
      const timer = setTimeout(() => finish(false), SUBAGENT_CONFIRM_TIMEOUT_MS)   // 无人场不悬挂
      const onAbort = (): void => finish(false)                                    // 父取消 → 卡消失 + 拒绝
      signal?.addEventListener('abort', onAbort, { once: true })
      pendingSubAgent.resolve = finish
      set({ pendingSubAgentConfirmation: { sessionId, description, toolCall } })
    })
  },

  resolveSubAgentConfirmation: (allow) => { pendingSubAgent.resolve?.(allow) },

  resolveToolConfirmation: (toolCallId, confirmed, alwaysAllow = false) => {
    const pending = pendingConfirmations.get(toolCallId)
    if (pending) {
      pendingConfirmations.delete(toolCallId)
      if (pending.isCurrent?.() === false) { pending.resolve(false); return }
      // A 档：用户选「本项目内始终允许」且决策带可固化提案 → 落 workspace 规则。
      // 写入失败不阻断本次批准（下次仍会询问，fail-closed）。
      const rule = ruleFromApproval(pending.decision, pending.projectPath, pending.args ?? {}, confirmed, alwaysAllow)
      if (rule && pending.projectPath) {
        const target = pending.projectPath
        void appendApprovalRule(target, rule).catch((e) => {
          // 写入失败不阻断本次批准（下次会重新询问），但必须留痕 —— 否则用户以为「已记住」（评审 I3）
          renderLog('error', 'Approval', t('log.render.approvalRuleSaveFailed').replace('{err}', () => String(e)))
        })
      }
      pending.resolve(confirmed)
    }
  },

  restoreArchives: async () => {
    const mySeq = ++archiveLoadSeq
    try {
      const list = await ipc.invoke('fs:agent-archive-list')
      const restored: AgentConversation[] = []
      const sessions = new Map<string, LedgerSession>()
      for (const meta of list) {
        let raw: string | null | undefined
        if (meta.ledger) {
          const result = await ipc.invoke('fs:agent-ledger-read', meta.id).catch(() => ({ status: 'unavailable' } as const))
          const session = result && connectedLedger(result)
          sessions.set(meta.id, session ?? {})
          raw = session?.archive
        } else {
          raw = await ipc.invoke('fs:agent-archive-read', meta.id)
        }
        if (!raw) continue
        const conv = parseArchive(raw)
        if (conv) restored.push(conv)
      }
      if (mySeq !== archiveLoadSeq) return // 旧请求晚到不覆盖
      if ([...sessions.values()].some(session => !session.source)) ledgerFailure('cmd.ledgerUnavailable')
      if ([...sessions.values()].some(session => session.pending)) ledgerFailure('cmd.ledgerPending')
      set(state => {
        // 顺序二次调用（HMR 重执行/未来刷新入口）按 id 去重，避免整体重复
        const existingIds = new Set(state.conversations.map(c => c.id))
        const merged = [...restored.filter(c => !existingIds.has(c.id)), ...state.conversations]
        // 重复加载不刷新已有编辑的来源水位，否则陈旧视图可覆盖其他窗口的更新。
        const ledgerSessions = new Map(state.ledgerSessions)
        for (const [id, session] of sessions) {
          if (!ledgerSessions.has(id)) {
            ledgerSessions.set(id, existingIds.has(id) ? { ...session, blocked: 'conflict' } : session)
          }
        }
        return { conversations: merged, ledgerSessions }
      })
    } catch {
      // 恢复失败静默（首次启动无归档目录属正常）
    }
  },

  forkFromMessage: (messageId, target) => {
    const conv = get().getActiveConversation()
    if (!conv) return null
    const idx = conv.messages.findIndex(message => target ? message === target : message.id === messageId)
    if (idx < 0) return null
    if (get().ledgerActivationId === conv.id) return null
    if (get().ledgerSessions.has(conv.id)) return forkLedger(conv, idx, `${conv.title}${t('agent.forkSuffix')}`)
    // 复制到起点（含）——system 消息 + in-flight streaming 占位符显式过滤（评审注意点已核验：
    //   生成链路独立构建 system——sendMessage 每轮经 buildAgentSystemPromptAsync 重建（调用点 :524）+
    //   historyMessages 候选消息的 role!=='system' 过滤（:596 preCompressMessages / :640 candidateMessages），
    //   过滤不影响 fork 后新会话生成；
    //   此处过滤只为保持会话数据干净；streaming 占位符不复制——fork 后其流式更新仍指向原会话 id）
    const forkMsgs = conv.messages
      .slice(0, idx + 1)
      .filter(m => m.role !== 'system' && !m.streaming)
      .map(m => ({ ...m }))
    const newConv: AgentConversation = {
      ...conv,
      id: genId(),
      title: `${conv.title}${t('agent.forkSuffix')}`,
      messages: forkMsgs,
      parentId: conv.id,
      forkMessageId: messageId,
      // rewound 不复制（新会话无归档）
      rewound: undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    set(s => ({
      // 与 createConversation 一致的 prepend（列表合同「最新的排在前面」）；history 面板按
      // updatedAt 排序故视觉不受影响，但 deleteConversation 的 filtered[0] 回退激活依赖该序
      conversations: [newConv, ...s.conversations],
      activeConversationId: newConv.id,
      contextDetails: null,
    }))
    get().persistCurrent(newConv.id)
    // B3：分卷随 fork 复制 —— 派生会话按**自己的 id** 寻址分卷，不复制则展开必然 ENOENT（评审 I12）
    void copyAllOriginals(conv.id, newConv.id).catch(() => { /* 复制失败不阻断 fork */ })
    return newConv.id
  },

  /**
   * B7：把压缩产物标为失效（历史变更后调用）。
   * 回退或恢复消息改变历史，直接标记已有摘要失效。批次指纹记录生成时使用的输入，
   * 旧归档的指纹含义不同，因此归档恢复时沿用原有事件标记。
   */
  invalidateCompactions: (conversationId) => {
    const id = conversationId ?? get().activeConversationId
    if (!id) return
    set(state => {
      // 观测和摘要都绑定到产生它们的会话。
      const sendObservations = { ...state.sendObservations }
      delete sendObservations[id]
      return {
        sendObservations,
        conversations: state.conversations.map(conv => {
          if (conv.id !== id || (!conv.compressed?.length && !conv.rollingSummary)) return conv
          return {
            ...conv,
            compressed: conv.compressed?.map(batch => ({ ...batch, invalidated: true })),
            rollingSummaryInvalidated: true,
          }
        }),
      }
    })
  },

  /** B3：按需读该批次的分卷原文 */
  loadBatchOriginal: async (batch) => {
    const conv = get().getActiveConversation()
    if (!conv) return null
    return readBatchOriginal(conv.id, batch)
  },

  /** B3：移除该压缩 —— 原文插回历史、批次移出 compressed、摘要按剩余批次重算 */
  removeCompaction: async (batch) => {
    const conv = get().getActiveConversation()
    if (!conv) return
    const target = (conv.compressed ?? []).find(b => b.batch === batch)
    if (!target) return

    if (get().ledgerSessions.has(conv.id)) {
      if (get().generating || get().ledgerActivationId === conv.id) return
      const project = captureAgentProject()
      const matches = captureCompactionSource(conv)
      const isCurrent = () => !get().generating && project.isCurrent() && matches(get().getActiveConversation() ?? undefined)
      try {
        // 选定批次与其后的各批分卷按逆序校验、回放，再和更新后的视图一起提交。
        const patch = await prepareManualRestore(conv, batch, true)
        const removed = conv.compressed?.slice(conv.compressed.indexOf(target)).map(item => item.batch)
        if (!await saveLedgerProjection(conv, patch, isCurrent, { removed, clearObservation: true })) {
          toast.error(t('ccr.commandArchiveFailed'))
        } else if (target.compressionTrial) {
          // 主动恢复原文记为试用的负反馈，使用原检查点标识去重。
          void recordTrialObservation(target.compressionTrial, true, false)
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('ccr.regenerateNoOriginal'))
      }
      return
    }

    // 原文不可恢复时不插回（宁可保留 rest，也不制造"部分历史"的错觉）
    const originals = target.recoverable === false ? null : await readBatchOriginal(conv.id, batch)
    // 分卷同步删除：批号一旦复用，同号覆盖会销毁另一批原文（评审 C1）
    void deleteBatchOriginal(conv.id, batch).catch(() => { /* 分卷清理失败不阻断 */ })

    set(state => ({
      // P0-1：原文插回历史 → 实发观测失效
      sendObservations: {},
      conversations: state.conversations.map(c => {
        if (c.id !== conv.id) return c
        const remaining = (c.compressed ?? []).filter(b => b.batch !== batch)
        // ⚠️ 原文**整体前插**（不按 createdAt 排序）：同一次往返里 user/assistant 的
        // createdAt 常相同，稳定排序会让被移除批次落到队尾、历史变成 assistant 先于 user（评审 I10）
        const messages = originals ? [...originals, ...c.messages] : c.messages
        return {
          ...c,
          messages,
          compressed: remaining,
          // ⚠️ 摘要**不再拼接**（评审 I2）：它的契约是**迭代合并**（batch N 的摘要已含 batch 1..N-1），
          // 拼接会造成内容重复、并轻易越过 300-token 注入上限。移除任一批次后摘要无法精确重算，
          // 诚实的做法是标记"需重生成"（用户可经分卷原文重生成）
          rollingSummary: remaining.length > 0 ? c.rollingSummary : undefined,
          rollingSummaryInvalidated: remaining.length > 0 || undefined,
          updatedAt: Date.now(),
        }
      }),
    }))
    get().persistCurrent(conv.id)
    // 自学习压缩 v1：移除压缩 = 强负反馈（v1 只统计，不自动动作——移除动机多样，避免误伤）
    void recordLearningFeedback('revert')
  },

  /**
   * P1-3：读分卷原文重生成该批摘要（设计已承诺、此前缺失）。
   *
   * 语义（评审注意）：以**该批原文为唯一输入**重建（oldSummary = ''）——移除批次后
   * 剩余批次的迭代链已断，任何"拼接式重建"都会与既有摘要契约（迭代合并）冲突；
   * 重建结果成为新的 M1 并清除失效标记（摘要恢复注入）。不改动历史消息。
   */
  regenerateBatchSummary: async (batch) => {
    const conv = get().getActiveConversation()
    if (!conv) return null
    // 生成期间禁止：与 rewind 同款守卫（历史/摘要写回会和流式回收竞争）
    if (get().generating || get().ledgerActivationId === conv.id) return t('ccr.regenerateBusy')
    const target = (conv.compressed ?? []).find(b => b.batch === batch)
    if (!target) return t('ccr.regenerateNoBatch')
    const runtime = getAgentRuntimePorts()
    const project = captureAgentProject(runtime)
    const matchesSource = captureCompactionSource(conv)
    const initialGeneration = generationSeq
    const modelId = conv.modelId ?? useLLMStore.getState().defaultModelId
    const summaryModelId = runtime.models.forPurpose('summarize') ?? modelId
    // 分卷、配置和模型响应均可能迟到。会话、项目或摘要模型变化后，本次结果即失效。
    const isSourceCurrent = () => !get().generating && generationSeq === initialGeneration && project.isCurrent()
      && matchesSource(get().getActiveConversation() ?? undefined)
      && (runtime.models.forPurpose('summarize') ?? (conv.modelId ?? useLLMStore.getState().defaultModelId)) === summaryModelId

    const reportSourceChanged = () => {
      const message = t('ccr.regenerateSourceChanged')
      renderLog('warn', 'Agent', message)
      return message
    }

    // 分卷缺失 / 标记不可恢复 → 可读错误（不静默）
    const usesLedger = get().ledgerSessions.has(conv.id)
    const archived = target.recoverable === false || (usesLedger && target.original.length)
      ? null : await readBatchOriginalForSummary(conv.id, batch)
    const originals = target.recoverable === false ? null : archived?.messages ?? (usesLedger ? target.original : null)
    if (!isSourceCurrent()) return reportSourceChanged()
    if (!originals || originals.length === 0) {
      renderLog('error', 'Agent', t('ccr.regenerateNoOriginal'))
      return t('ccr.regenerateNoOriginal')
    }
    if (!modelId) {
      renderLog('error', 'Agent', t('ccr.regenerateNoModel'))
      return t('ccr.regenerateNoModel')
    }

    // 自学习压缩：与压缩主路径**同口径**注入激活规则提示（D1 修复）——重生成正是用户
    // 对摘要不满意时的修复入口，学到的保留/省略要求在此缺席等于规则在最需要处失效。
    // 读配置失败 → 不带提示生成（与引入前逐字一致），不阻断。
    let hints: string[] = []
    try {
      const cfg = await ipc.invoke('config:get')
      hints = composeLearningHints(readFixedCompressionRules(cfg))
    } catch { /* 读配置失败：不带提示（降级） */ }
    if (!isSourceCurrent()) return reportSourceChanged()

    let summary: string
    let facts: readonly string[] = []
    try {
      // W1 批 2：重生成同样按档位给长度指令（此前固定 250，与注入上限脱钩）
      const regenPolicy = resolveContextPolicyFor(modelId)
      summary = await generateConversationSummary({
        oldSummary: '', batch: originals, modelId, hints, maxTokens: regenPolicy.m1BudgetTokens, isSourceCurrent,
        collectFacts: value => { facts = value },
      })
    } catch (e) {
      if (!isSourceCurrent()) return reportSourceChanged()
      // 失败不污染状态（批次/摘要保持原样，用户可重试）
      const msg = t('ccr.regenerateFailed').replace('{error}', String(e))
      renderLog('error', 'Agent', msg)
      return msg
    }
    if (!isSourceCurrent()) return reportSourceChanged()
    // 回执与压缩主路径同口径（头插，防重放）
    const summaryWithReceipts = prependCompactionReceipts(originals, summary)

    if (usesLedger) {
      const saved = await saveLedgerProjection(conv, {
        compressed: (conv.compressed ?? []).map(item => item.batch === batch
          ? { ...item, summary: summaryWithReceipts, invalidated: false } : item),
        rollingSummary: summaryWithReceipts,
        rollingSummaryInvalidated: false,
      }, isSourceCurrent, { checkpoint: { id: crypto.randomUUID(), batch, summary: summaryWithReceipts, facts } })
      return saved ? null : isSourceCurrent() ? t('ccr.commandArchiveFailed') : reportSourceChanged()
    }

    const saved = await saveLegacyCompactionProjection(conv, {
      compressed: (conv.compressed ?? []).map(item => item.batch === batch
        ? { ...item, summary: summaryWithReceipts, invalidated: false,
            pendingExperience: archived ? legacyCompactionExperience(conv.id, archived.originalHash, facts) : undefined }
        : item),
      // 重建摘要成为新的 M1，历史未变，沿用已有的发送观测。
      rollingSummary: summaryWithReceipts,
      rollingSummaryInvalidated: false,
    }, isSourceCurrent)
    if (!saved) {
      if (!isSourceCurrent()) return reportSourceChanged()
      const message = t('ccr.commandArchiveFailed')
      renderLog('error', 'Save:AgentCompaction', message)
      return message
    }
    // 自学习压缩 v1：重生成 = 弱负反馈（v1 只统计）
    void recordLearningFeedback('regeneration')
    return null   // 成功：卡片据此清除内联错误
  },

  rewindToMessage: (messageId, target) => {
    // 生成期间不可回退：截断占位符进归档而 LLM 仍继续烧 token（onDone 写回旧 conv——回复丢失无信号）。
    // 守卫放 store 层最稳（发送方唯一入口），UI 禁用留后续
    if (get().generating) return false
    const conv = get().getActiveConversation()
    if (!conv || get().ledgerActivationId === conv.id) return false
    const idx = conv.messages.findIndex(message => target ? message === target : message.id === messageId)
    if (idx < 0) return false
    const truncated = conv.messages.slice(idx + 1)
    // 回退到最后一条消息：无截断内容，空 entry 无意义（不 append）
    if (truncated.length === 0) return false
    const entry: RewoundBranch = { messageId, messages: truncated, rewoundAt: Date.now() }
    set(s => ({
      conversations: s.conversations.map(c =>
        c.id === conv.id
          ? { ...c, messages: c.messages.slice(0, idx + 1), rewound: [...(c.rewound ?? []), entry] }
          : c
      ),
    }))
    // B7：截断历史 → 既有压缩产物与当前历史不符，标失效（不注入）
    get().invalidateCompactions(conv.id)
    get().persistCurrent(conv.id)
    return true
  },

  restoreRewound: (entryIndex) => {
    // 生成期间不可恢复：归档 append 进流式会话会与 onDone 写回竞争（与 rewindToMessage 的 F3 守卫对称）
    if (get().generating) return false
    const conv = get().getActiveConversation()
    if (!conv || get().ledgerActivationId === conv.id || !conv.rewound || entryIndex < 0 || entryIndex >= conv.rewound.length) return false
    const entry = conv.rewound[entryIndex]
    set(s => ({
      conversations: s.conversations.map(c =>
        c.id === conv.id
          ? { ...c, messages: [...c.messages, ...entry.messages], rewound: c.rewound?.filter((_, i) => i !== entryIndex) }
          : c
      ),
    }))
    // B7：恢复被截断的消息 → 历史变了，压缩产物同样失效
    get().invalidateCompactions(conv.id)
    get().persistCurrent(conv.id)
    return true
  },

  setMessageFeedback: (messageId, feedback, target) => {
    const { conversations, activeConversationId } = get()
    if (!activeConversationId || get().ledgerActivationId === activeConversationId) return
    set({
      conversations: conversations.map(c =>
        c.id === activeConversationId
          ? {
              ...c,
              messages: c.messages.map(m =>
                // 再点同一档即取消（toggle）——与常见反馈控件的行为一致
                (target ? m === target : m.id === messageId) ? { ...m, feedback: m.feedback === feedback ? undefined : feedback } : m
              ),
            }
          : c
      ),
    })
    get().persistCurrent(activeConversationId)
  },

  appendWorkflowCompletion: (runId, title, status) => {
    // 线② 2b D5：工作流完成回执（对话内卡片为主）。无活跃会话（自动化 headless）时静默 no-op——
    // 该场景无对话上下文可挂卡，完成通知仍由 App.tsx 的 ActionToast 兜底。
    const { conversations, activeConversationId } = get()
    if (!activeConversationId) return
    const conv = conversations.find(c => c.id === activeConversationId)
    if (!conv) return
    const receipt: AgentMessage = {
      id: genId(),
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      artifacts: [{ type: 'workflow.progressed', runId, step: status === 'failed' ? 'failed' : 'completed', pct: 100, name: title, metadata: { status } }],
    }
    set({
      conversations: conversations.map(c =>
        c.id === activeConversationId
          ? { ...c, messages: [...c.messages, receipt], updatedAt: Date.now() }
          : c
      ),
    })
    get().persistCurrent(activeConversationId)
  },

  renameConversation: (id, title) => {
    const next = title.trim()
    if (!next) return
    set({
      conversations: get().conversations.map(c =>
        c.id === id ? { ...c, title: next, updatedAt: Date.now() } : c
      ),
    })
    get().persistCurrent(id)
  },

  archiveConversation: (id, archived) => {
    set({
      conversations: get().conversations.map(c => (c.id === id ? { ...c, archived } : c)),
    })
    get().persistCurrent(id)
  },

  pinConversation: (id, pinned) => {
    set({
      conversations: get().conversations.map(c => (c.id === id ? { ...c, pinned } : c)),
    })
    get().persistCurrent(id)
  },

  duplicateConversation: (id) => {
    const src = get().conversations.find(c => c.id === id)
    if (!src) return
    if (get().ledgerActivationId === id) return
    if (get().ledgerSessions.has(id)) {
      forkLedger(src, null, src.title)
      return
    }
    // 消息 id 必须重新生成：沿用原 id 会让「消息级 fork/rewind/feedback」在两条会话间串味
    const copy: AgentConversation = {
      ...src,
      id: genId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      parentId: src.id,
      forkMessageId: undefined,   // 整条复制 ≠ 从某条消息分叉
      pinned: false,
      archived: false,
      messages: src.messages.map(m => ({ ...m, id: genId() })),
    }
    set(state => ({ conversations: [copy, ...state.conversations], activeConversationId: copy.id, contextDetails: null }))
    get().persistCurrent(copy.id)
    // B3：分卷随 duplicate 复制（同 fork 的理由，评审 I12）
    void copyAllOriginals(id, copy.id).catch(() => { /* 复制失败不阻断 */ })
  },

  renameWorkspace: (projectPath, name) => {
    const next = name.trim()
    if (!next) return
    const key = projectPath || '__none__'
    const inGroup = (p?: string) => (p || '__none__') === key
    set({
      conversations: get().conversations.map(c => (inGroup(c.projectPath) ? { ...c, projectName: next } : c)),
    })
    // 该组每条都要落盘（persistCurrent 是按会话的）
    for (const c of get().conversations) {
      if (inGroup(c.projectPath)) get().persistCurrent(c.id)
    }
  },

  deleteWorkspace: (projectPath) => {
    const key = projectPath || '__none__'
    const ids = get().conversations
      .filter(c => (c.projectPath || '__none__') === key)
      .map(c => c.id)
    // 逐条复用 deleteConversation：活跃会话回退、读去重清空、归档文件删除都已覆盖
    for (const id of ids) get().deleteConversation(id)
  },

  persistCurrent: async (convId?: string) => {
    // 始终按产生变更的会话 ID 保存，切换标签后仍能写回原会话的流式结果。
    const targetId = convId ?? get().activeConversationId
    if (!targetId || get().ledgerActivationId === targetId) return false
    const doWrite = (cid: string) => {
      if (get().ledgerSessions.has(cid)) return queueLedgerWrite(cid, () => {
        const conversation = get().conversations.find(c => c.id === cid)
        return conversation ? { archive: serializeArchive(conversation) } : undefined
      })
      return mutateArchive(cid, () => {
      // 排队期间可能已提交压缩，写盘时再取快照以免延迟归档覆盖新视图。
        const conv = get().conversations.find(c => c.id === cid)
        return conv && !get().ledgerSessions.has(cid)
          ? ipc.invoke('fs:agent-archive-write', cid, serializeArchive(conv)) : Promise.resolve({ success: false })
      })
    }
    if (get().ledgerSessions.has(targetId)) return doWrite(targetId)
    if (persistTimer) {
      clearTimeout(persistTimer.handle)
    }
    const write = doWrite(targetId)
    const handle = setTimeout(() => {
      persistTimer = null
      void doWrite(targetId)
    }, 500)
    persistTimer = { id: targetId, handle }
    return write
  },
}))

/** 安装屏障不能自动提交的聊天状态；试点账本的未知回执不可由普通归档覆盖。 */
export function hasUnsettledAgentUpdateWork(): boolean {
  const state = useAgentStore.getState()
  return state.generating || Boolean(state.ledgerActivationId) ||
    Boolean(state.manualCompaction && state.manualCompaction.stage !== 'error' && state.manualCompaction.stage !== 'notice') ||
    [...state.ledgerSessions.values()].some(session => Boolean(session.pending || session.pendingFork || session.blocked))
}

/** 安装前重写已加载会话的最新快照，并取消旧的 500ms 补写计时器。 */
export async function flushAgentArchivesForUpdate(): Promise<boolean> {
  if (hasUnsettledAgentUpdateWork()) return false
  const conversations = useAgentStore.getState().conversations.map(conversation => ({ id: conversation.id, snapshot: conversation }))
  const prior = [...pendingArchiveMutations.values()]
  cancelArchivePersistTimer()
  try {
    const writes = conversations.map(({ id }) => useAgentStore.getState().persistCurrent(id))
    // persistCurrent 会排一条补写；本次已显式提交最新快照，无须在冻结后再次触发。
    cancelArchivePersistTimer()
    const [saved, earlier] = await Promise.all([Promise.all(writes), Promise.all(prior)])
    const current = useAgentStore.getState().conversations
    return saved.every(Boolean) && earlier.every(Boolean) && !hasUnsettledAgentUpdateWork() &&
      pendingArchiveMutations.size === 0 && persistTimer === null && current.length === conversations.length &&
      conversations.every(({ id, snapshot }) => current.find(item => item.id === id) === snapshot)
  } catch {
    return false
  }
}

useAgentStore.subscribe((state, previous) => {
  if (state.activeConversationId !== previous.activeConversationId && state.manualCompaction) state.cancelManualCompaction()
  if (!state.generating && previous.generating && state.manualCompaction?.stage === 'queued') {
    // 等当前回合的收尾同步完成，再读取新的闭合历史。
    queueMicrotask(() => void useAgentStore.getState().runQueuedCompaction())
  }
})
