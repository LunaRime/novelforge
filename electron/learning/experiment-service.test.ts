import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { LLMStreamOptions } from '../llm/provider.interface'
import { defaultLearningExperimentSettings, resolveLearningExperimentSettings } from '../../src/shared/learning-experiments'
import type { LearningExperimentRequest } from '../../src/shared/learning-experiments'
import { LearningExperimentBudget } from './experiment-budget'
import { LearningExperimentService, strategySample } from './experiment-service'

function setup() {
  let paused = false
  let settings = { ...defaultLearningExperimentSettings }
  const generate = vi.fn(async (_messages, options: LLMStreamOptions) => {
    options.onDone('candidate', { promptTokens: 110, completionTokens: 12, totalTokens: 122 })
  })
  const budget = new LearningExperimentBudget(new DatabaseSync(':memory:'))
  const service = new LearningExperimentService({
    budget: () => budget,
    readSettings: () => settings,
    isPaused: () => paused,
    resolveModel: () => ({ generate, outputLimit: 300, prices: { input: 1, output: 2 } }),
  })
  return {
    service, generate, budget,
    setEnabled() { settings = { ...settings, paidStrategy: true, paidExperience: true } },
    setPaused() { paused = true },
  }
}

const experience: LearningExperimentRequest = { kind: 'experience', input: 'a scoped candidate', sourceKey: 'request-1', modelId: 'summary' }

describe('模型学习只有独立授权和只读出站路径', () => {
  it('旧开关和异常配置无法授权，暂停期间不占用调用，正常调用只有文本且从不重试', async () => {
    expect(resolveLearningExperimentSettings({ enabled: true })).toEqual(defaultLearningExperimentSettings)
    expect(resolveLearningExperimentSettings({ version: 1, paidExperience: true, dailyLimitUsdMicros: -1 }).dailyLimitUsdMicros).toBe(0)
    const first = setup()
    await expect(first.service.run(experience)).resolves.toEqual({ status: 'skipped', reason: 'disabled' })
    expect(first.generate).not.toHaveBeenCalled()
    first.setEnabled()
    await expect(first.service.run({ ...experience, input: '大'.repeat(4_000) })).resolves
      .toEqual({ status: 'skipped', reason: 'invalid-input' })
    first.setPaused()
    await expect(first.service.run(experience)).resolves.toEqual({ status: 'skipped', reason: 'paused' })
    expect(first.budget.usage(new Date()).experienceCalls).toBe(0)
    first.budget.close()

    const next = setup()
    next.setEnabled()
    await expect(next.service.run({ ...experience, tools: [{ name: 'write-file' }] })).resolves
      .toMatchObject({ status: 'completed', content: 'candidate', costUsdMicros: 134 })
    const [messages, options] = next.generate.mock.calls[0]
    expect(messages).toEqual([{ role: 'system', content: expect.any(String) }, { role: 'user', content: experience.input }])
    expect(options).toMatchObject({ maxTokens: 300, maxSerializedInputTokens: 4_000, singleAttempt: true })
    expect(options).not.toHaveProperty('tools')
    await expect(next.service.run(experience)).resolves.toEqual({ status: 'skipped', reason: 'duplicate' })
    expect(next.generate).toHaveBeenCalledTimes(1)
    next.budget.close()
  })

  it('适配器证实发送前预算不足时释放已预留金额和调用，但保留来源记录', async () => {
    const test = setup()
    test.setEnabled()
    test.generate.mockImplementationOnce(async (_messages, options) => {
      options.onError('limit', 'context_budget_exceeded')
    })
    await expect(test.service.run(experience)).resolves.toMatchObject({ status: 'skipped', reason: 'invalid-input' })
    expect(test.budget.usage(new Date())).toMatchObject({ experienceCalls: 0, reservedOrSpentUsdMicros: 0, inFlight: false })
    await expect(test.service.run(experience)).resolves.toMatchObject({ status: 'skipped', reason: 'duplicate' })
    test.budget.close()
  })

  it('已准入试用绕过抽样后仍然共用每日试验额度，失败后不能多发', async () => {
    const fixture = setup()
    fixture.setEnabled()
    fixture.generate.mockImplementation(async (_messages, options) => options.onError('unavailable'))
    const request = { ...experience, kind: 'strategy' as const }
    try {
      for (const sourceKey of ['trial-1', 'trial-2']) {
        await expect(fixture.service.run({ ...request, sourceKey }, 1, true)).resolves
          .toEqual({ status: 'failed', reason: 'provider' })
      }
      await expect(fixture.service.run({ ...request, sourceKey: 'trial-3' }, 1, true)).resolves
        .toEqual({ status: 'skipped', reason: 'call-limit' })
      expect(fixture.generate).toHaveBeenCalledTimes(2)
    } finally { fixture.budget.close() }
  })
  it('稳定采样，候选工具调用无任何执行效果，取消后抛弃结果并保留已用额度', async () => {
    const test = setup()
    test.setEnabled()
    const sources = Array.from({ length: 1_000 }, (_, index) => 'snapshot-' + index)
    const sampled = sources.filter(strategySample)
    expect(sampled.length).toBeGreaterThan(75)
    expect(sampled.length).toBeLessThan(125)
    expect(sources.filter(strategySample)).toEqual(sampled)
    const skip = { ...experience, kind: 'strategy', sourceKey: sources.find(id => !strategySample(id))! }
    await expect(test.service.run(skip)).resolves.toEqual({ status: 'skipped', reason: 'not-sampled' })
    test.generate.mockImplementationOnce(async (_messages, options) => {
      options.onDone('invalid', undefined, [{ id: 'some-id', name: 'write_chapter', arguments: {} }])
    })
    await expect(test.service.run({ ...experience, kind: 'strategy', sourceKey: sampled[0] })).resolves
      .toEqual({ status: 'failed', reason: 'invalid-output' })
    test.generate.mockImplementationOnce(async (_messages, options) => {
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }))
      options.onDone('late candidate')
    })
    const pending = test.service.run(experience, 7)
    expect(test.service.cancel('experience', 24)).toBe(false)
    expect(test.service.cancel('experience', 7)).toBe(true)
    await expect(pending).resolves.toEqual({ status: 'cancelled', reason: 'cancelled' })
    expect(test.budget.usage(new Date())).toMatchObject({ strategyCalls: 1, experienceCalls: 1, inFlight: false })
    expect(test.generate).toHaveBeenCalledTimes(2)
    test.budget.close()
  })
})
