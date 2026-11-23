import { LLMRequestBudgetError, planTextRequestOutput } from '../../src/shared/llm-request-budget'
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
  const outputTokens = planTextRequestOutput(
    model, Buffer.byteLength(serializedInput), options.maxTokens, options.allowOutputReduction === true,
  )
  if (outputTokens === undefined) {
    throw new LLMRequestBudgetError(t('error.llmContextBudgetExceeded'))
  }

  // 输入与生成参数各自只有顶层 JSON 对象，且字段互斥。只拼接对象内容，避免再次扫描长文本。
  const serializedParameters = JSON.stringify(parameters(outputTokens))
  return `${serializedInput.slice(0, -1)},${serializedParameters.slice(1)}`
}
