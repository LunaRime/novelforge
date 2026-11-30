import { planRequestBudget, type ChatBranchSnapshot } from '../../core'
import type { AgentMessage } from '../../shared/agent-conversation'
import type { ModelProfile } from '../../shared/ipc-channels'
import { LEARNING_EXPERIMENT_LIMITS } from '../../shared/learning-experiments'
import { snapshotModelRequestLimits } from '../../shared/llm-request-budget'
import { providerTextInput } from '../../shared/llm-text-input'
import { learningModelPrices } from '../../shared/model-prices'
import { ipc } from '../ipc-client'
import { buildCcrSummaryPrompt, serializeCcrSummaryBatch, summaryMessages, type SummaryRequestMeasurement } from './ccr-summary'
import {
  captureLiveCompressionEvidence, chooseCompressionStrategy, compressionStrategyOutputLimit,
  evaluateCompressionPair, freezeCompressionExperiment, strategyPoolKey, type CompressionStrategyStore, type CompressionExperimentOutput,
  type CompressionTrialRef,
  type CompressionStrategyId, type FrozenCompressionExperiment,
} from './compression-strategy'

const encoder = new TextEncoder()
const LIMIT = LEARNING_EXPERIMENT_LIMITS.strategy
const PRIVATE_CONTENT = /(?:\b(?:api[_ -]?key|password|authorization|bearer|secret|credential)\s*[:=]|\bsk-[A-Za-z0-9_-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:密钥|密码|访问令牌)\s*[:：])/iu

interface ExperimentInput {
  enabled: boolean
  source?: ChatBranchSnapshot
  batch: AgentMessage[]
  taskId: string
  taskAnchor: string
  taskKind: string
  previousSummary: string
  hints: string[]
  model: ModelProfile
  summaryModel: ModelProfile
  outputLimit: number
  downstreamLimit: number
  locale: string
  isCurrent(): boolean
}

export interface AutomaticExperiment {
  frozen: FrozenCompressionExperiment
  choice: ReturnType<typeof chooseCompressionStrategy>
  baselineLimit: number
  candidateLimit: number
  candidatePrompt: string
  poolKey: string
  taskId: string
  groupId: string
  summaryModel: ModelProfile
}

function mayUseShadowMessage(message: AgentMessage): boolean {
  return (message.role === 'user' || message.role === 'assistant') && !message.images?.length
    && !message.toolCalls?.length && !message.artifacts?.length && !message.legacyArtifacts?.length
    && !message.error && !PRIVATE_CONTENT.test(message.content)
}

export async function prepareAutomaticExperiment(
  input: ExperimentInput, readStore: () => Promise<CompressionStrategyStore>,
): Promise<AutomaticExperiment | null> {
  const { source, summaryModel } = input
  // 自动后台仅尝试可由原始聊天核验、无附件/工具输出且可单请求装下的闭合来源。
  if (!input.enabled || !source || input.previousSummary || !input.isCurrent()
    || !input.batch.every(mayUseShadowMessage)) return null
  const budgetOptions = { counting: 'estimated' as const, requiredInputTokens: 0 }
  const plan = planRequestBudget(snapshotModelRequestLimits(summaryModel), { ...budgetOptions, outputTokens: input.outputLimit })
  if (!plan.fits || plan.outputTokens > LIMIT.output || plan.outputTokens < 2) return null
  const text = serializeCcrSummaryBatch(input.batch)
  const baselineLimit = plan.outputTokens
  const candidateLimit = compressionStrategyOutputLimit('candidate-v1', baselineLimit)
  const candidatePrompt = buildCcrSummaryPrompt('', text, input.hints, candidateLimit)
  const baselinePrompt = buildCcrSummaryPrompt('', text, input.hints, baselineLimit)
  const windowLimit = Math.min(plan.inputLimit, LIMIT.input)
  const inputLength = (prompt: string) => encoder.encode(JSON.stringify(providerTextInput(summaryModel.protocol, summaryMessages(prompt, true)))).byteLength
  if (inputLength(candidatePrompt) > windowLimit || inputLength(baselinePrompt) > windowLimit) return null

  const evidence = captureLiveCompressionEvidence(input.batch)
  if (!evidence) return null
  const frozen = await freezeCompressionExperiment({
    source, branchId: crypto.randomUUID(), messages: input.batch, taskAnchor: input.taskAnchor,
    inputBudget: windowLimit, outputBudget: baselineLimit, downstreamInputBudget: input.downstreamLimit, evidence,
  })
  if (!frozen || !input.isCurrent()) return null
  const poolKey = strategyPoolKey({
    taskKind: input.taskKind, providerAdapter: input.model.protocol, modelFamily: input.model.modelName,
    modelVersion: input.model.id, contextBucket: Math.max(1, 2 ** Math.floor(Math.log2(Math.max(1, input.model.contextWindow)))),
    language: input.locale, schemaVersion: 1, summaryModelId: summaryModel.id, summaryModelVersion: summaryModel.modelName,
  })
  const state = await readStore()
  if (!input.isCurrent()) return null
  const choice = chooseCompressionStrategy(state, poolKey, input.taskId, true)
  return { frozen, choice, poolKey, taskId: input.taskId,
    groupId: source.conversationId,
    baselineLimit, candidateLimit, candidatePrompt, summaryModel,
  }
}

export function sameCompactionOriginal(frozen: FrozenCompressionExperiment, messages: readonly AgentMessage[]): boolean {
  // 本试验已排除工具、附件和产物。读取分卷后的兼容解码不影响这四个来源字段。
  return messages.length === frozen.messages.length && messages.every((message, index) => {
    const original = frozen.messages[index]
    return message.id === original.id && message.role === original.role && message.createdAt === original.createdAt
      && message.content === original.content
  })
}

export function measuredCompressionOutput(
  experiment: AutomaticExperiment, strategy: CompressionStrategyId, summary: string, downstreamInputTokens: number,
  measurement: SummaryRequestMeasurement, recoveryOk: boolean,
): CompressionExperimentOutput {
  const usage = measurement.usage
  const prices = learningModelPrices(experiment.summaryModel)
  const output = usage ? Math.max(usage.completionTokens, usage.totalTokens - usage.promptTokens) : 0
  return {
    strategy, summary, downstreamInputTokens, sourceManifestHash: experiment.frozen.sourceManifestHash,
    inputTokens: usage?.promptTokens ?? 0, outputTokens: output, latencyMs: measurement.elapsedMs,
    costMicros: usage && prices ? Math.ceil(usage.promptTokens * prices.input + output * prices.output) : null,
    recoveryOk, toolExecutions: 0, basis: 'measured',
  }
}

/** 对照先核验已提交分卷。试验只获得冻结输入，输出仅形成分数，不能改写会话。 */
export async function runCompressionShadow(
  experiment: AutomaticExperiment, baseline: CompressionExperimentOutput,
  candidateDownstream: (summary: string) => number, isCurrent: () => boolean,
  subscribe: (onChange: () => void) => () => void,
): Promise<void> {
  if (!isCurrent() || !baseline.recoveryOk || !baseline.inputTokens) return
  const cancel = subscribe(() => {
    if (!isCurrent()) void ipc.invoke('learning-experiment:cancel', 'strategy').catch(() => {})
  })
  const result = await ipc.invoke('learning-experiment:run', {
    kind: 'strategy', sourceKey: experiment.frozen.sourceManifestHash, modelId: experiment.summaryModel.id,
    input: experiment.candidatePrompt, maxOutputTokens: experiment.candidateLimit,
  }).finally(cancel)
  if (!isCurrent() || result.status !== 'completed' || !result.usage) return
  const candidate = measuredCompressionOutput(experiment, 'candidate-v1', result.content, candidateDownstream(result.content),
    { usage: result.usage, elapsedMs: result.elapsedMs }, true)
  const comparison = evaluateCompressionPair(experiment.frozen, baseline, { ...candidate, costMicros: result.costUsdMicros })
  await ipc.invoke('config:compression-strategy', {
    kind: 'pair', poolKey: experiment.poolKey,
    pair: { sampleId: experiment.frozen.sourceManifestHash, groupId: experiment.groupId, comparison },
  })
}

export async function recordTrialObservation(trial: CompressionTrialRef, hardPass: boolean, candidateRecovered: boolean): Promise<void> {
  try {
    await ipc.invoke('config:compression-strategy', {
      kind: 'observe', poolKey: trial.poolKey, trialId: trial.trialId,
      observation: { id: trial.observationId, taskId: trial.taskId, hardPass, baselineRecovered: true, candidateRecovered },
    })
  } catch {
    // 观察失败不更改正文或已经保存的检查点。
  }
}