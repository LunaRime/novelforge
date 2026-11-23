import { planRequestBudget } from '../../core'
import type { AgentConversation, AgentMessage } from '../../shared/agent-conversation'
import { snapshotModelRequestLimits } from '../../shared/llm-request-budget'
import { localeVariants, t } from '../../shared/locale'
import { computeConversationDependencyHash, prependCompactionReceipts, type CompressedBatch } from './archive-codec'
import { checkSummaryFidelity, collectBatchEntities } from './ccr-fidelity'
import { generateConversationSummary } from './ccr-summary'
import { selectClosedCompactionBatch, type CompactRequest } from './compact-command'
import { readOriginalsForRestore } from './compaction-originals'
import { resolveContextPolicyFor } from './context-policy'
import { computePrefixFingerprint } from './prefix-accounting'
import { getAgentRuntimePorts } from './runtime-ports'
import { estimateTokens } from './token-budget'

export type CompactionViewPatch = Pick<AgentConversation, 'messages' | 'compressed' | 'rollingSummary' | 'rollingSummaryInvalidated'>

type PreviewDetails = {
  summary: string
  count: number
  before: number
  after: number
  cost: number | null
  missing: string[]
  blockingError?: string
}

type ViewSequence = { id: string; conversationId: string }
export type ManualCompactionView = ViewSequence & (
  | { stage: 'queued' | 'running' | 'saving' }
  | { stage: 'preview'; details: PreviewDetails }
  | { stage: 'notice' | 'error'; message: string }
)

export type CompactOptions = Exclude<CompactRequest, { mode: 'restore' }>

export interface ManualCandidate {
  originals: AgentMessage[]
  checkpoint: CompressedBatch
  patch: CompactionViewPatch
  details: PreviewDetails
  /** 暂存在候选中，只有确认并提交检查点时才交给事务层。 */
  facts: readonly string[]
}

const SECTION_KEYS = ['ccr.summarySectionFacts', 'ccr.summarySectionInstructions', 'ccr.summarySectionTasks', 'ccr.summarySectionDecisions'] as const

function originalHash(messages: AgentMessage[]): string {
  return computePrefixFingerprint(JSON.stringify(messages))
}

/** 把恢复锚点定在压缩后视图的同 ID 次序，兼容通过迁移保留的重复 ID。 */
export function createCompactionAnchor(
  batch: AgentMessage[], rest: AgentMessage[], start: number, countOccurrences: boolean,
): NonNullable<CompressedBatch['manualCheckpoint']> {
  const nextMessageId = rest[start].id
  const nextMessageOccurrence = countOccurrences ? rest.slice(0, start + 1).filter(message => message.id === nextMessageId).length : undefined
  return { id: crypto.randomUUID(), nextMessageId, nextMessageOccurrence, originalHash: originalHash(batch) }
}

/** 准备候选时不写会话或原文分卷。预览和直接提交共用本函数。 */
export async function prepareManualCompaction(
  conv: AgentConversation, modelId: string | undefined, request: CompactOptions,
  characterNames: string[], isSourceCurrent: () => boolean, includeFacts = false,
): Promise<ManualCandidate | null> {
  const { batch, rest, startIndex } = selectClosedCompactionBatch(conv.messages)
  if (batch.length === 0) return null
  if (!modelId) throw new Error(t('ccr.regenerateNoModel'))
  const oldSummary = conv.rollingSummaryInvalidated ? '' : conv.rollingSummary ?? ''
  const count = (messages: AgentMessage[]) => messages.reduce((total, m) => total + estimateTokens(m.content), 0)
  const originalTokens = count(batch)
  const restTokens = count(rest)
  const before = originalTokens + restTokens + estimateTokens(oldSummary)
  const policy = resolveContextPolicyFor(modelId)
  const model = getAgentRuntimePorts().models.snapshot().models.find(m => m.id === modelId)
  const { inputLimit } = planRequestBudget(snapshotModelRequestLimits(model), {
    counting: 'estimated', outputTokens: 1, requiredInputTokens: 0,
  })
  const target = Math.min(inputLimit, policy.historyCeilingTokens, request.target ?? Infinity)
  if (request.target !== undefined && before <= target) return null
  const maxTokens = Math.min(policy.m1BudgetTokens, target - restTokens)
  if (maxTokens < 1) throw new Error(t('ccr.commandTargetTooSmall'))

  let cost: number | null = 0
  let facts: readonly string[] = []
  const summary = await generateConversationSummary({
    oldSummary, batch, modelId, maxTokens, isSourceCurrent,
    collectFacts: includeFacts ? value => { facts = value } : undefined,
    manual: { focus: request.focus, onUsage: value => { cost = value === null || cost === null ? null : cost + value } },
  })
  const withReceipts = prependCompactionReceipts(batch, summary)
  const after = restTokens + estimateTokens(withReceipts)
  const fidelity = checkSummaryFidelity(collectBatchEntities(batch, { characterNames }), withReceipts)
  const headings = new Set(summary.split('\n').map(line => line.trim()))
  const missingSections = SECTION_KEYS.filter(key => !localeVariants(key).some(title => headings.has(title)))
  // 确认前检查结构、写入目标和压缩后的预算。其他可检测缺项仍在预览里展示。
  const blockingError = missingSections.length > 0 || fidelity.missingKinds.includes('write-target')
    ? t('ccr.commandInvalidSummary')
    : after > target ? t('ccr.commandTargetTooSmall')
      : after >= before ? t('ccr.commandNoGain') : undefined
  const checkpoint: CompressedBatch = {
    batch: Math.max(0, ...(conv.compressed ?? []).map(item => item.batch)) + 1,
    original: [], summary: withReceipts, compressedAt: Date.now(), originalTokens,
    originalBytes: new TextEncoder().encode(JSON.stringify(batch)).byteLength,
    originalCount: batch.length, recoverable: true, beforeTokens: before, afterTokens: after, changeTokens: before - after,
    dependencyHash: computeConversationDependencyHash({ messages: batch }),
    fidelity: { extracted: fidelity.extracted, retained: fidelity.retained, ratio: fidelity.ratio },
    manualCheckpoint: createCompactionAnchor(batch, rest, startIndex, includeFacts),
  }
  const missing = [...new Set([
    ...missingSections.map(key => t(key).replace(/^##\s+/u, '')),
    ...fidelity.misses.map(item => item.value),
  ])]
  return {
    originals: batch,
    checkpoint,
    patch: { messages: rest, compressed: [...(conv.compressed ?? []), checkpoint], rollingSummary: withReceipts, rollingSummaryInvalidated: undefined },
    details: { summary: withReceipts, count: batch.length, before, after, missing, cost, blockingError },
    facts,
  }
}

/** 恢复选定检查点及其后续批次；逐批回放原文布局，完全不走聊天引擎。 */
export async function prepareManualRestore(
  conv: AgentConversation, checkpointId: string | number, usesLedger = false,
): Promise<CompactionViewPatch> {
  const batches = conv.compressed ?? []
  const index = batches.findIndex(batch => typeof checkpointId === 'number' ? batch.batch === checkpointId : batch.manualCheckpoint?.id === checkpointId)
  if (index < 0) throw new Error(t('ccr.commandMissingCheckpoint'))
  const suffix = batches.slice(index)
  const byBatch = new Map(suffix.map(batch => [batch.batch, batch]))
  const originals = await readOriginalsForRestore(conv.id, suffix, (id, messages) => {
    const expected = byBatch.get(id)?.manualCheckpoint?.originalHash
    return expected === undefined || originalHash(messages) === expected
  })
  if (!originals) throw new Error(t('ccr.regenerateNoOriginal'))

  let messages = conv.messages
  const ids = new Set(messages.map(message => message.id))
  for (const batch of [...suffix].reverse()) {
    const entries = originals.get(batch.batch)!
    const checkpoint = batch.manualCheckpoint
    if (usesLedger && checkpoint && !checkpoint.nextMessageOccurrence
      && messages.filter(message => message.id === checkpoint.nextMessageId).length > 1) {
      throw new Error(t('ccr.commandRestoreConflict'))
    }
    let occurrence = checkpoint?.nextMessageOccurrence ?? 1
    const anchor = checkpoint
      ? messages.findIndex(message => message.id === checkpoint.nextMessageId && --occurrence === 0)
      : messages.findIndex(message => message.role !== 'system')
    if (anchor < 0) throw new Error(t('ccr.commandRestoreConflict'))
    for (const message of entries) {
      // 旧锚点只有 ID，遇到重复时无法判定当时的位置。
      if ((!usesLedger || (checkpoint && !checkpoint.nextMessageOccurrence)) && ids.has(message.id)) {
        throw new Error(t('ccr.commandRestoreConflict'))
      }
      ids.add(message.id)
    }
    messages = [...messages.slice(0, anchor), ...entries, ...messages.slice(anchor)]
  }
  const remaining = batches.slice(0, index)
  return {
    messages, compressed: remaining,
    rollingSummary: remaining.at(-1)?.summary,
    // 较早摘要可能依赖随后编辑过的历史，按旧恢复路径重新验证后才允许注入。
    rollingSummaryInvalidated: remaining.length > 0 || undefined,
  }
}
