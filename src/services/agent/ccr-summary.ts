import { planRequestBudget, RuntimeScopeChanged } from '../../core'
import { getAgentRuntimePorts, type AgentRuntimePorts } from './runtime-ports'
import type { AgentMessage } from '../../shared/agent-conversation'
import type { ModelProfile, TokenUsage } from '../../shared/ipc-channels'
import { learningStrategySystemPrompt } from '../../shared/learning-experiments'
import { t } from '../../shared/locale'
import { MAX_TOKENS_CAP } from '../../shared/llm-constants'
import { snapshotModelRequestLimits } from '../../shared/llm-request-budget'
import { providerTextInput } from '../../shared/llm-text-input'
import { ipc } from '../ipc-client'
import { calculateCost } from '../llm/prompt-cache'
import { parseSharedFacts } from '../memory/shared-memory'

/** 组装 CCR 摘要 prompt：第 N 次压缩输入 = 旧 rollingSummary + 新压缩批原文（迭代规则见设计 §4.2）
 *  @param maxTokens 摘要**生成长度指令**（W1 批 2：与注入上限同源，由 `context-policy.m1BudgetTokens` 给；
 *         缺省 250 = 引入前文案。只调注入端会出现"给了 400 额度、摘要仍按 250 生成"的死额度。） */
export function buildCcrSummaryPrompt(
  oldSummary: string,
  batchText: string,
  hints?: string[],
  maxTokens?: number,
  manual?: { focus?: string; includeSharedFacts?: boolean },
): string {
  // P1-1：固定分节的标题字符串单一来源——prompt 里的 {facts}/{instructions}/{tasks}/{decisions}
  // 由分节标题键填充；注入端（context-builder.trimSessionSummary）按同源值跨语言裁剪
  const maxT = maxTokens ?? SUMMARY_DEFAULT_MAX_TOKENS
  // 字数只用于提示模型估长，实际输出额度随请求下发。
  const maxChars = Math.round(maxT * 1.6)
  const parts = [t('ccr.summaryPrompt')
    .replace('{facts}', t('ccr.summarySectionFacts'))
    .replace('{instructions}', t('ccr.summarySectionInstructions'))
    .replace('{tasks}', t('ccr.summarySectionTasks'))
    .replace('{decisions}', t('ccr.summarySectionDecisions'))
    .replace('{maxTokens}', String(maxT))
    .replace('{maxChars}', String(maxChars))]
  // 自学习压缩 v1：把已激活规则的本地化保留/省略提示加入摘要请求。
  if (hints && hints.length > 0) {
    parts.push(`${t('ccr.learnedHintsHeader')}\n${hints.map(h => `- ${h}`).join('\n')}`)
  }
  if (manual?.focus) {
    // 焦点仅调整摘要关注的位置，固定分节和原有约束仍然适用。
    parts.push(t('ccr.commandFocusPrompt').replace('{focus}', () => JSON.stringify(manual.focus)))
  }
  if (oldSummary) {
    parts.push(`${t('ccr.oldSummaryLabel')}\n${oldSummary}`)
  }
  parts.push(`${t('ccr.batchLabel')}\n${batchText}`)
  // 事务候选可以按需提取事实；兼容手动摘要只生成原有固定分节。
  if (!manual || manual.includeSharedFacts) parts.push(t('ccr.sharedFactsInstruction'))
  return parts.join('\n\n')
}

/** 摘要生成长度指令的缺省值（与 `SESSION_SUMMARY_BUDGET_TOKENS` 300 的注入上限留余量） */
export const SUMMARY_DEFAULT_MAX_TOKENS = 250
// 限制单次压缩作业的费用。常规 Agent 聊天步数由自己的执行策略管理。
const MAX_SUMMARY_CALLS = 32
const textEncoder = new TextEncoder()
export const summaryMessages = (content: string, experimental = false) => [
  ...(experimental ? [{ role: 'system' as const, content: learningStrategySystemPrompt }] : []),
  { role: 'user' as const, content },
]

export function serializeCcrSummaryBatch(batch: readonly AgentMessage[]): string {
  return batch
    .map(m => `${m.role === 'user' ? t('ccr.roleUser') : t('ccr.roleAssistant')}: ${m.content}${m.images?.length ? `\n${t('agent.historyImageOmitted')}` : ''}`)
    .join('\n\n')
}

export interface SummaryRequestMeasurement {
  usage?: TokenUsage
  elapsedMs: number
}

/**
 * 计算 JSON 字符串中单个码点的 UTF-8 长度。保留转义开销和 Unicode 边界，
 * 便于单次扫描确定分块位置，无需反复序列化整段历史。
 */
function jsonCodePointBytes(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2
  if (code < 0x20) return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code >= 0xd800 && code <= 0xdfff) return 6
  return code < 0x10000 ? 3 : 4
}

function findChunkEnd(text: string, start: number, capacity: number): number {
  let end = start
  while (end < text.length) {
    const code = text.codePointAt(end)!
    const bytes = jsonCodePointBytes(code)
    if (bytes > capacity) break
    capacity -= bytes
    end += code > 0xffff ? 2 : 1
  }
  return end
}

/** 生成滚动摘要，每块按实际摘要路由的窗口规划；失败时由调用方保留历史并降级。 */
export async function generateConversationSummary(opts: {
  oldSummary: string
  batch: AgentMessage[]
  modelId: string
  /** 自学习压缩：激活规则的提示（缺省 = 不追加，行为与引入前一致） */
  hints?: string[]
  /** 期望输出上限（缺省 250），由模型上限进一步约束。 */
  maxTokens?: number
  /** 项目、会话或摘要路由变化时，停止后续分块和事实交付。 */
  isSourceCurrent?: () => boolean
  /** 返回尚未持久化的事实候选，由调用方随归档或账本检查点提交。 */
  collectFacts?: (facts: readonly string[]) => void
  /** 手动候选记录费用和焦点；是否提取事务候选由 collectFacts 决定。 */
  manual?: { focus?: string; onUsage: (cost: number | null) => void }
  /** 获得独立授权的试验与活动摘要共用消息结构。 */
  experiment?: { measure: (measurement: SummaryRequestMeasurement) => void }
}): Promise<string> {
  const batchText = serializeCcrSummaryBatch(opts.batch)
  // 先解析压缩路由，再取该模型的窗口。缺少压缩路由时沿用调用方模型。
  const { models } = getAgentRuntimePorts()
  const mid = models.forPurpose('summarize') ?? opts.modelId
  const model = models.snapshot().models.find(m => m.id === mid)
  const capability = snapshotModelRequestLimits(model)
  const budgetOptions = {
    counting: 'estimated' as const,
    outputTokens: Math.min(opts.maxTokens ?? SUMMARY_DEFAULT_MAX_TOKENS, MAX_TOKENS_CAP),
  }
  const { fits: hasWindow, outputTokens, inputLimit } = planRequestBudget(capability, { ...budgetOptions, requiredInputTokens: 0 })
  if (!hasWindow) throw new Error(t('ccr.requestTooLarge'))
  // 即使所有请求都把整个输入额度留给原文也装不下时，直接结束，免去已知无效的调用。
  const maxTranscriptBytes = inputLimit * MAX_SUMMARY_CALLS
  if (batchText.length * 6 > maxTranscriptBytes && findChunkEnd(batchText, 0, maxTranscriptBytes) < batchText.length) {
    throw new Error(t('ccr.requestCallLimit'))
  }
  const facts = new Set<string>()
  const manualPrompt = opts.manual && { focus: opts.manual.focus, includeSharedFacts: Boolean(opts.collectFacts) }
  let offset = 0
  let rolling = opts.oldSummary
  let calls = 0
  do {
    if (opts.isSourceCurrent?.() === false) throw new RuntimeScopeChanged()
    if (calls === MAX_SUMMARY_CALLS) throw new Error(t('ccr.requestCallLimit'))
    // 先为固定指令、旧摘要、学习提示及消息封套留足空间，剩余额度才可装入原文。
    // 用厂商适配器相同的文本封套估算 UTF-8 字节，主进程在实际发送前复核。
    const base = buildCcrSummaryPrompt(rolling, '', opts.hints, outputTokens, manualPrompt)
    const requiredInputTokens = textEncoder.encode(JSON.stringify(providerTextInput(model?.protocol, summaryMessages(base, !!opts.experiment)))).byteLength
    const { fits, remainingInputTokens } = planRequestBudget(capability, { ...budgetOptions, requiredInputTokens })
    const end = findChunkEnd(batchText, offset, remainingInputTokens)
    if (!fits || (end === offset && offset < batchText.length)) throw new Error(t('ccr.requestTooLarge'))

    const prompt = buildCcrSummaryPrompt(rolling, batchText.slice(offset, end), opts.hints, outputTokens, manualPrompt)
    const response = await requestSummary(models, mid, model, prompt, outputTokens, !!opts.experiment)
    opts.experiment?.measure(response.measurement)
    rolling = response.content
    opts.manual?.onUsage(response.cost)
    if (!rolling.trim()) throw new Error(t('ccr.emptySummary'))
    if (opts.collectFacts) {
      for (const fact of parseSharedFacts(rolling)) facts.add(fact)
    }
    offset = end
    calls++
  } while (offset < batchText.length)

  if (opts.isSourceCurrent?.() === false) throw new RuntimeScopeChanged()
  // 所有分块成功且来源仍有效后才交付，失败或取消时不会留下部分事实。
  opts.collectFacts?.([...facts])
  return rolling
}

async function requestSummary(
  models: AgentRuntimePorts['models'],
  mid: string,
  model: ModelProfile | undefined,
  prompt: string,
  maxTokens: number,
  experimental: boolean,
): Promise<{ content: string; cost: number | null; measurement: SummaryRequestMeasurement }> {
  const startTime = Date.now()
  const response = await models.generate(summaryMessages(prompt, experimental), mid, { temperature: 0.2, priority: 12, maxTokens })
  const duration = Date.now() - startTime
  const usage = response.usage

  if (!response.success) {
    // 失败落库 success:0（对照 agent-store.ts 失败分支惯例）
    try {
      await ipc.invoke('db:log-llm-call', {
        model_id: mid,
        model_name: model?.name ?? model?.modelName ?? '',
        purpose: 'ccr_summary',
        prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
        duration_ms: duration, success: 0,
        error_message: response.error ?? 'ccr summary failed',
      })
    } catch { /* 日志失败不影响主流程 */ }
    throw new Error(response.error ?? 'ccr summary failed')
  }

  // 落库 purpose 'ccr_summary'（区别于 agent 面板调用，P2 缓存命中/成本统计可区分）
  const cost = usage && model
    ? calculateCost(model, usage.promptTokens, usage.completionTokens, (usage.cachedTokens ?? 0) > 0).totalCost
    : null
  try {
    await ipc.invoke('db:log-llm-call', {
      model_id: mid,
      model_name: model?.name ?? model?.modelName ?? '',
      purpose: 'ccr_summary',
      prompt_tokens: usage?.promptTokens ?? 0,
      completion_tokens: usage?.completionTokens ?? 0,
      total_tokens: usage?.totalTokens ?? 0,
      cached_tokens: usage?.cachedTokens ?? 0,
      duration_ms: duration,
      success: 1,
      error_message: '',
      cost: cost ?? 0,
    })
  } catch {
    // 日志失败不影响压缩主流程
  }

  return { content: response.content, cost, measurement: { usage, elapsedMs: duration } }
}
