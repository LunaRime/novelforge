import { isAgentResultSourceHash, type AgentResultWriteReceipt } from '../../shared/agent-result-reference'
import { t } from '../../shared/locale'
import type { LLMMessage } from './agent-engine'
import { stripDsmlTokens } from './dsml-tool-calls'
import { truncateToTokenBudget } from './token-budget'

interface ReadResult {
  toolName: string
  content: string
}

export interface ToolObservationPart {
  observation: string
  readResult?: ReadResult
}

export interface ToolObservationBatch {
  parts: ToolObservationPart[]
  diagnosis?: string | null
}

/** 写入回执和其它工具结果共用这一封套，只有成功只读结果可替换正文。 */
export function formatToolObservation(parts: string[], diagnosis?: string | null): string {
  const content = diagnosis ? [`${t('engine.parsePartialDiagnosis')}\n${diagnosis}`, ...parts] : parts
  return `${t('engine.observationHeader')}\n\n${content.join('\n\n')}\n\n${t('engine.observationFooter')}`
}

/** 清理工具结果和引用摘录里的 XML 与 DSML 标记，原文仍按字节保存。 */
export function sanitizeObservation(content: string): string {
  return stripDsmlTokens(content)
    .replace(/<\/tool_result>/gi, '')
    .replace(/<tool_result/gi, '')
    .replace(/<\/tool_call>/gi, '')
    .replace(/<tool_call/gi, '')
}

const REFERENCE_EXCERPT_TOKENS = 64

interface ObservationReplacement {
  message: LLMMessage
  batch: ToolObservationBatch
}

/** 优先处理最大只读结果。所有替换凑足缺口后才返回可发送的副本。 */
export async function stageToolObservationReferences(
  messages: LLMMessage[], observations: ReadonlyMap<LLMMessage, ToolObservationBatch>, deficit: number,
  measure: (message: LLMMessage) => number,
  writeResult: (content: string) => Promise<AgentResultWriteReceipt>, stopped: () => boolean,
): Promise<Map<LLMMessage, ObservationReplacement> | null> {
  const candidates: Array<{ message: LLMMessage; batch: ToolObservationBatch; index: number; source: ReadResult; size: number }> = []
  const referenceLabel = t('engine.resultBudgetReference')
  const minimumReferenceInput = measure({ role: 'user', content: referenceLabel.replace('{hash}', '0'.repeat(64)).replace('{path}', '') })
  for (const message of messages) {
    const batch = observations.get(message)
    if (!batch) continue
    for (const [index, part] of batch.parts.entries()) {
      if (!part.readResult) continue
      const size = measure({ role: 'user', content: part.observation })
      if (size > minimumReferenceInput) candidates.push({ message, batch, index, source: part.readResult, size })
    }
  }
  // 即使移除所有候选全文也腾不出所需空间时，直接返回现有预算错误。
  if (candidates.reduce((size, candidate) => size + candidate.size, 0) <= deficit) return null
  candidates.sort((a, b) => b.size - a.size)

  const staged = new Map<LLMMessage, ObservationReplacement>()
  const receipts = new Map<string, AgentResultWriteReceipt>()
  for (const candidate of candidates) {
    if (stopped()) return null
    const { content, toolName } = candidate.source
    const receipt: AgentResultWriteReceipt = receipts.get(content) ?? await writeResult(content).catch(() => ({ success: false }))
    receipts.set(content, receipt)
    if (stopped()) return null
    const { path, sourceHash } = receipt
    if (!receipt.success || !path || !isAgentResultSourceHash(sourceHash) || sanitizeObservation(path) !== path) continue

    const note = referenceLabel.replace('{hash}', sourceHash).replace('{path}', () => path)
    const before = staged.get(candidate.message) ?? { message: candidate.message, batch: candidate.batch }
    const excerpt = sanitizeObservation(truncateToTokenBudget(content, REFERENCE_EXCERPT_TOKENS))
    const withExcerpt = buildReferenceObservation(before, candidate.index, toolName, note, excerpt)
    const previousCost = measure(before.message)
    // 当前引用带摘录就能填平缺口时保留摘录，否则先尝试更紧凑的引用。
    const replacement = previousCost - measure(withExcerpt.message) >= deficit || !excerpt
      ? withExcerpt : buildReferenceObservation(before, candidate.index, toolName, note, '')
    const savings = previousCost - measure(replacement.message)
    if (savings <= 0) continue
    staged.set(candidate.message, replacement)
    deficit -= savings
    if (deficit <= 0) return staged
  }
  return null
}

function buildReferenceObservation(before: ObservationReplacement, index: number, toolName: string, note: string, excerpt: string): ObservationReplacement {
  const parts = [...before.batch.parts]
  const body = excerpt ? `${note}\n\n${excerpt}` : note
  parts[index] = { observation: `<tool_result name="${toolName}">\n${body}\n</tool_result>` }
  return {
    message: { ...before.message, content: formatToolObservation(parts.map(part => part.observation), before.batch.diagnosis) },
    batch: { ...before.batch, parts },
  }
}
