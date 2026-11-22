import { planRequestBudget } from '../../src/core'
import { LLMRequestBudgetError, snapshotModelRequestLimits } from '../../src/shared/llm-request-budget'
import { t } from '../../src/shared/locale'
import type { LLMGenerateOptions, ResolvedModelProfile } from './provider.interface'

/** 校验已经过协议转换的完整文本输入，然后复用该 JSON 生成实际 HTTP 请求体。 */
export function serializeBudgetedTextRequest(
  model: ResolvedModelProfile,
  options: Pick<LLMGenerateOptions, 'maxTokens' | 'allowOutputReduction'>,
  input: object,
  parameters: (maxTokens: number) => object,
): string {
  const serializedInput = JSON.stringify(input)
  const plan = planRequestBudget(snapshotModelRequestLimits(model), {
    counting: 'estimated',
    outputTokens: options.maxTokens,
    outputMode: options.allowOutputReduction ? 'fit-window' : 'fixed',
    // 厂商 tokenizer 未核实时使用 UTF-8 字节估算，加上预算的未知计数余量。
    requiredInputTokens: Buffer.byteLength(serializedInput),
  })
  if (!plan.fits || (!options.allowOutputReduction && plan.outputTokens !== options.maxTokens)) {
    throw new LLMRequestBudgetError(t('error.llmContextBudgetExceeded'))
  }

  // 输入与生成参数各自只有顶层 JSON 对象，且字段互斥。只拼接对象内容，避免再次扫描长文本。
  const serializedParameters = JSON.stringify(parameters(plan.outputTokens))
  return `${serializedInput.slice(0, -1)},${serializedParameters.slice(1)}`
}
