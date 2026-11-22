import { describe, expect, it } from 'vitest'
import { createModelCapabilitySnapshot, planRequestBudget } from '../core'

describe('统一请求预算', () => {
  it.each([
    [8192, 256, 7680],
    [32768, 984, 31528],
    [131072, 3933, 126883],
    [1048576, 31458, 1016862],
  ])('按 %i token 模型窗口预留输出和精确计数余量', (contextWindow, safetyTokens, inputLimit) => {
    const capability = createModelCapabilitySnapshot({ contextWindow })
    expect(planRequestBudget(capability, { counting: 'measured', outputTokens: 256, requiredInputTokens: inputLimit }))
      .toMatchObject({ safetyTokens, inputLimit, remainingInputTokens: 0, fits: true })
  })

  it('合并端点的独立硬限制，历史比例只应用于必需输入后的剩余空间', () => {
    const capability = createModelCapabilitySnapshot(
      { contextWindow: 131072, maxInputTokens: 12000, maxOutputTokens: 3000 },
      { contextWindow: 32768, maxInputTokens: 10000, maxOutputTokens: 4096 },
    )
    expect(capability).toMatchObject({ contextWindow: 32768, maxInputTokens: 10000, maxOutputTokens: 3000 })
    expect(planRequestBudget(capability, {
      counting: 'estimated', outputTokens: 4096, requiredInputTokens: 6000, historyFraction: 0.75,
    })).toMatchObject({ outputTokens: 3000, safetyTokens: 4916, remainingInputTokens: 4000, historyLimit: 3000, fits: true })
  })

  it('未知窗口采用保守回退，拒绝放不下的必需输入', () => {
    const capability = createModelCapabilitySnapshot({ maxOutputTokens: 4096 })
    expect(capability).toMatchObject({ contextWindow: 8192, capabilitySource: 'fallback', reasoningAccounting: 'unknown' })
    expect(planRequestBudget(capability, { counting: 'estimated', outputTokens: 300, requiredInputTokens: 6663 }))
      .toMatchObject({ safetyTokens: 1229, inputLimit: 6663, fits: true })
    expect(planRequestBudget(capability, { counting: 'estimated', outputTokens: 300, requiredInputTokens: 6664 }))
      .toMatchObject({ remainingInputTokens: 0, historyLimit: 0, fits: false })
  })

  it('单独占用总窗口的推理额度进入窗口计算，输出内推理只占一次', () => {
    const options = { counting: 'estimated', outputTokens: 1000, reasoningTokens: 200, requiredInputTokens: 0 } as const
    const separate = createModelCapabilitySnapshot({}, { reasoningAccounting: 'additional-context' })
    const included = createModelCapabilitySnapshot({}, { reasoningAccounting: 'output' })
    expect(planRequestBudget(separate, options)).toMatchObject({ outputTokens: 1000, inputLimit: 5763 })
    expect(planRequestBudget(included, options)).toMatchObject({ outputTokens: 1000, inputLimit: 5963 })
  })

  it('输出预留超过小窗口的可用空间时拒绝计划，即使输入为空', () => {
    const capability = createModelCapabilitySnapshot({ contextWindow: 1000, maxOutputTokens: 1000 })
    expect(planRequestBudget(capability, { counting: 'estimated', outputTokens: 800, requiredInputTokens: 0 }))
      .toMatchObject({ inputLimit: 0, fits: false })
    expect(planRequestBudget(capability, { counting: 'estimated', outputTokens: 200, requiredInputTokens: NaN }).fits)
      .toBe(false)
  })
})
