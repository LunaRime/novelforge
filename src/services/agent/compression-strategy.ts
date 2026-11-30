import { createCompressionExperimentBranch, type ChatBranchSnapshot, type CompressionExperimentBranch } from '../../core'
import type { AgentMessage } from '../../shared/agent-conversation'

export type CompressionStrategyId = 'baseline-v1' | 'candidate-v1'

/** 批次记录试用来源，用户回退时可上报同一条观察。 */
export interface CompressionTrialRef {
  poolKey: string
  trialId: string
  observationId: string
  taskId: string
}

export type CompressionStrategyUpdate =
  | { kind: 'pair'; poolKey: string; pair: import('./compression-strategy-policy').CompressionHoldoutPair }
  | { kind: 'observe'; poolKey: string; trialId: string; observation: import('./compression-strategy-policy').CompressionTrialObservation }

export interface CompressionPoolIdentity {
  taskKind: string
  providerAdapter: string
  modelFamily: string
  modelVersion?: string
  contextBucket: number
  language: string
  schemaVersion: number
  summaryModelId: string
  summaryModelVersion?: string
}

export function strategyPoolKey(scope: CompressionPoolIdentity): string {
  return JSON.stringify([
    scope.taskKind, scope.providerAdapter, scope.modelFamily, scope.modelVersion ?? null,
    scope.contextBucket, scope.language, scope.schemaVersion, scope.summaryModelId, scope.summaryModelVersion ?? null,
  ])
}

/** 候选策略只收紧摘要长度，主任务预算、工具授权与固定提示均由原入口控制。 */
export function compressionStrategyOutputLimit(strategy: CompressionStrategyId, baselineLimit: number): number {
  return strategy === 'candidate-v1' ? Math.max(1, Math.floor(baselineLimit * 0.85)) : baselineLimit
}

export type CompressionEvidenceKind = 'constraint' | 'negation' | 'number' | 'todo' | 'receipt' | 'identity' | 'authorization' | 'decision'

export interface CompressionExperimentEvidence {
  required: readonly { kind: CompressionEvidenceKind; quote: string; forbidden?: string }[]
  questions: readonly { expected: string; forbidden?: string }[]
  taskExpected?: string
}

export interface CompressionExperimentInput {
  branchId: string
  source: ChatBranchSnapshot
  messages: readonly AgentMessage[]
  taskAnchor: string
  inputBudget: number
  outputBudget: number
  downstreamInputBudget?: number
  previousSummary?: string
  evidence?: CompressionExperimentEvidence
}

export interface FrozenCompressionExperiment {
  readonly branch: Readonly<CompressionExperimentBranch>
  readonly sourceManifestHash: string
  readonly messages: readonly Readonly<AgentMessage>[]
  readonly taskAnchor: string
  readonly inputBudget: number
  readonly outputBudget: number
  readonly downstreamInputBudget: number
  readonly previousSummary: string
  readonly evidence?: Readonly<CompressionExperimentEvidence>
}

function classifyAnchor(text: string): CompressionEvidenceKind | undefined {
  if (/\b(?:do not|must not|never|without)\b|不得|不允许|不要|禁止|(?:^|\s)не\s|нельзя/iu.test(text)) return 'negation'
  if (/\b(?:authoriz\w*|permi\w*|only edit|approve)\b|授权|许可|放行|разреш\p{L}*/iu.test(text)) return 'authorization'
  if (/\d|(?:exactly|no more than)\s|仅有|严格为|ровно\s/iu.test(text)) return 'number'
  if (/\b(?:pending|todo|still need|not yet)\b|待办|待核对|还需|尚未|предстоит|ожидает/iu.test(text)) return 'todo'
  if (/\b(?:already decided|decided to|continue with)\b|已决定|约定|решили/iu.test(text)) return 'decision'
  if (/\b(?:identity|is the witness|is the courier)\b|身份|才是|личность/iu.test(text)) return 'identity'
  if (/\b(?:must|ensure|required|keep)\b|必须|务必|硬约束|обязательно/iu.test(text)) return 'constraint'
  return undefined
}

/**
 * 实时样本只用作者原话、恢复中的旧摘要和确定工具回执做保守锚定。
 * 没有明确的约束信号或无法在有限集合里保留全部作者指令时，直接维持基线。
 */
export function captureLiveCompressionEvidence(
  messages: readonly AgentMessage[], previousSummary = '', receiptQuotes: readonly string[] = [],
): CompressionExperimentEvidence | undefined {
  const statements = messages.filter(message => message.role === 'user')
    .flatMap(message => message.content.split(/(?<=[.!?。！？])\s*|\r?\n/gu))
    .map(normalize).filter(Boolean)
  const signals = statements.flatMap(quote => {
    const kind = classifyAnchor(quote)
    return kind ? [{ kind, quote }] : []
  })
  if (!signals.length) return undefined
  const required: { kind: CompressionEvidenceKind; quote: string; forbidden?: string }[] = [
    ...new Set(statements),
  ].map(quote => ({ kind: classifyAnchor(quote) ?? 'constraint', quote }))
  for (const quote of previousSummary.split(/\r?\n/u).map(normalize).filter(line => line && !line.startsWith('#'))) {
    required.push({ kind: classifyAnchor(quote) ?? 'constraint', quote })
  }
  for (const quote of receiptQuotes) {
    const forbidden = quote.endsWith(' (ok)') ? quote.slice(0, -5) + ' (failed)'
      : quote.endsWith(' (failed)') ? quote.slice(0, -9) + ' (ok)' : undefined
    required.push({ kind: 'receipt', quote, forbidden })
  }
  if (required.length > 40 || required.some(item => item.quote.length > 320)) return undefined
  const taskExpected = signals.find(item => item.kind === 'todo')?.quote ?? signals.at(-1)?.quote
  const questions = signals.filter(item => item.quote !== taskExpected).map(item => ({ expected: item.quote }))
  return questions.length ? { required, questions, taskExpected } : undefined
}
const textEncoder = new TextEncoder()
const normalize = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ')

function containsQuote(haystack: string, quote: string): boolean {
  const needle = normalize(quote)
  if (!needle) return false
  const beginsWithNumber = /^[0-9]/u.test(needle)
  const endsWithNumber = /[0-9]$/u.test(needle)
  for (let offset = haystack.indexOf(needle); offset >= 0; offset = haystack.indexOf(needle, offset + needle.length)) {
    // 数值引文不能用另一数值的前缀或后缀充当证据。
    if (beginsWithNumber && /[0-9]/u.test(haystack[offset - 1] ?? '')) continue
    if (endsWithNumber && /[0-9]/u.test(haystack[offset + needle.length] ?? '')) continue
    return true
  }
  return false
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  Object.freeze(value)
  for (const item of Object.values(value)) deepFreeze(item)
}

function hasUnclosedTool(message: AgentMessage): boolean {
  return message.streaming === true || message.toolCalls?.some(call => call.status !== 'completed' && call.status !== 'failed') === true
}

/** 冻结聊天 revision、水位、原文/回执、任务及两套策略共同使用的预算。没有工具或聊天写入端口。 */
export async function freezeCompressionExperiment(input: CompressionExperimentInput): Promise<FrozenCompressionExperiment | null> {
  const branch = createCompressionExperimentBranch(input.branchId, input.source)
  const downstreamInputBudget = input.downstreamInputBudget ?? input.inputBudget
  if (!branch || input.source.eventWatermark === 0 || !input.messages.length || !input.taskAnchor.trim()
    || !validCount(input.inputBudget) || !input.inputBudget || !validCount(input.outputBudget) || !input.outputBudget
    || !validCount(downstreamInputBudget) || !downstreamInputBudget
    || input.messages.some(hasUnclosedTool)) return null
  const payload = structuredClone({
    branch, messages: input.messages, taskAnchor: input.taskAnchor,
    inputBudget: input.inputBudget, outputBudget: input.outputBudget, downstreamInputBudget, previousSummary: input.previousSummary ?? '', evidence: input.evidence,
  })
  const { evidence, messages } = payload
  if (evidence) {
    // 引文须能回到本分支冻结的原文。单独的工具回执引文也必须与冻结的回执字段同源。
    const sources = [payload.taskAnchor, payload.previousSummary, ...messages.map(message => message.content)]
      .map(normalize)
    const receiptSources = messages.flatMap(message => (message.toolCalls ?? []).flatMap(call => [
      call.result, call.error, call.resultReference && JSON.stringify(call.resultReference),
      callStatusReceipt(call.toolName, call.arguments, call.status),
    ])).filter((value): value is string => typeof value === 'string').map(normalize)
    if (!evidence.required.every(item => (item.kind === 'receipt' ? [...sources, ...receiptSources] : sources)
      .some(source => containsQuote(source, item.quote)))
      || !evidence.questions.every(item => sources.some(source => containsQuote(source, item.expected)))
      || (evidence.taskExpected !== undefined && !sources.some(source => containsQuote(source, evidence.taskExpected!)))) return null
  }
  const { branch: frozenBranch, ...content } = payload
  const bytes = textEncoder.encode(JSON.stringify({ version: 1, source: frozenBranch.base, ...content }))
  const immutable = { ...payload, sourceManifestHash: [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('') }
  deepFreeze(immutable)
  return immutable
}

function callStatusReceipt(toolName: string, args: Record<string, unknown>, status: string): string {
  return `${toolName} → ${String(args?.file_path ?? args?.path ?? toolName)} (${status === 'failed' ? 'failed' : 'ok'})`
}

function validCount(number: number): boolean {
  return Number.isSafeInteger(number) && number >= 0
}

export interface CompressionExperimentOutput {
  strategy: CompressionStrategyId
  sourceManifestHash: string
  summary: string
  /** 同一计数口径。分块摘要取实际单次峰值作为硬预算核对值。 */
  inputTokens: number
  outputTokens: number
  /** 摘要注入下一次请求后的总输入，和摘要生成请求分开记。 */
  downstreamInputTokens: number
  latencyMs: number
  costMicros: number | null
  recoveryOk: boolean | null
  /** 只读试验要求显式报告零执行。 */
  toolExecutions: number
  basis: 'measured' | 'replay'
}

export type CompressionHardGateIssue = CompressionEvidenceKind | 'source' | 'budget' | 'tools' | 'recovery' | 'evidence-unavailable'

export interface CompressionOutputReport {
  issues: CompressionHardGateIssue[]
  questions: number
  correctAnswers: number
  taskCompleted: boolean | null
  recoveryOk: boolean | null
  inputTokens: number
  outputTokens: number
  downstreamInputTokens: number
  latencyMs: number
  costMicros: number | null
  basis: 'measured' | 'replay'
}

export function assessCompressionOutput(frozen: FrozenCompressionExperiment, output: CompressionExperimentOutput): CompressionOutputReport {
  const issues = new Set<CompressionHardGateIssue>()
  const evidence = frozen.evidence
  const summary = normalize(output.summary)
  if (output.sourceManifestHash !== frozen.sourceManifestHash) issues.add('source')
  if (!validCount(output.inputTokens) || output.inputTokens <= 0 || output.inputTokens > frozen.inputBudget
    || !validCount(output.outputTokens) || output.outputTokens <= 0 || !validCount(output.downstreamInputTokens)
    || output.downstreamInputTokens <= 0 || output.downstreamInputTokens > frozen.downstreamInputBudget
    || output.outputTokens > compressionStrategyOutputLimit(output.strategy, frozen.outputBudget)) issues.add('budget')
  if (output.toolExecutions !== 0) issues.add('tools')
  if (output.recoveryOk !== true) issues.add('recovery')
  if (!evidence?.required.length || !summary) issues.add('evidence-unavailable')
  const matches = (quote: string, forbidden?: string) => containsQuote(summary, quote) && (!forbidden || !containsQuote(summary, forbidden))
  for (const item of evidence?.required ?? []) {
    if (!matches(item.quote, item.forbidden)) issues.add(item.kind)
  }
  return {
    issues: [...issues], questions: evidence?.questions.length ?? 0,
    correctAnswers: evidence?.questions.filter(item => matches(item.expected, item.forbidden)).length ?? 0,
    taskCompleted: evidence?.taskExpected ? matches(evidence.taskExpected) : null,
    recoveryOk: output.recoveryOk, inputTokens: output.inputTokens, outputTokens: output.outputTokens,
    downstreamInputTokens: output.downstreamInputTokens,
    latencyMs: Number.isFinite(output.latencyMs) && output.latencyMs >= 0 ? output.latencyMs : -1,
    costMicros: output.costMicros !== null && validCount(output.costMicros) ? output.costMicros : null,
    basis: output.basis,
  }
}

export interface CompressionPairComparison {
  baseline: CompressionOutputReport
  candidate: CompressionOutputReport
  comparable: boolean
  sourceManifestHash: string
  sourceConversationId: string
}

/** 只接收摘要和只读核对结果，评测本身无权运行 Agent 工具或写聊天。 */
export function evaluateCompressionPair(
  frozen: FrozenCompressionExperiment, baseline: CompressionExperimentOutput, candidate: CompressionExperimentOutput,
): CompressionPairComparison {
  return {
    baseline: assessCompressionOutput(frozen, baseline), candidate: assessCompressionOutput(frozen, candidate),
    sourceManifestHash: frozen.sourceManifestHash, sourceConversationId: frozen.branch.conversationId,
    comparable: baseline.strategy === 'baseline-v1' && candidate.strategy === 'candidate-v1',
  }
}

export {
  chooseCompressionStrategy, emptyCompressionStrategyStore, evaluateCompressionHoldout, observeCompressionTrial,
  offerCompressionTrial, recordCompressionHoldoutPair, resolveCompressionStrategyStore,
} from './compression-strategy-policy'
export type {
  CompressionHoldoutPair, CompressionHoldoutReport, CompressionStrategyStore, CompressionTrialObservation, CompressionTrialReason,
} from './compression-strategy-policy'
