import { describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../shared/ipc-channels'
import type { AgentMessage } from '../../shared/agent-conversation'
import { emptyCompressionStrategyStore } from './compression-strategy'
import { prepareAutomaticExperiment, sameCompactionOriginal } from './compression-experiment-session'

const model = { id: 'profile', modelName: 'test', protocol: 'openai', contextWindow: 8192, maxTokens: 1024 } as ModelProfile
const batch: AgentMessage[] = [
  { id: 'u1', role: 'user', content: 'Only edit the draft. Do not change line 7. Pending: proofread.', createdAt: 1 },
  { id: 'a1', role: 'assistant', content: 'The draft is ready.', createdAt: 2 },
]
const fixture = {
  enabled: true,
  source: { kind: 'chat' as const, projectId: 'book', conversationId: 'conversation', branchId: 'chat', revision: 1, eventWatermark: 2 },
  batch, taskId: 'u2', taskAnchor: 'Continue checking the chapter.', taskKind: 'revision',
  previousSummary: '', hints: [], model, summaryModel: model, outputLimit: 300,
  downstreamLimit: 3584, locale: 'en-US', isCurrent: () => true,
}

describe('P4 自动压缩试验入口', () => {
  it('关闭授权、未落盘会话或私有工具数据时，连策略态也不读取', async () => {
    const read = vi.fn(async () => emptyCompressionStrategyStore())
    await expect(prepareAutomaticExperiment({ ...fixture, enabled: false }, read)).resolves.toBeNull()
    await expect(prepareAutomaticExperiment({ ...fixture, source: undefined }, read)).resolves.toBeNull()
    await expect(prepareAutomaticExperiment({ ...fixture, previousSummary: '未经分类的旧摘要' }, read)).resolves.toBeNull()
    await expect(prepareAutomaticExperiment({ ...fixture, batch: [{ ...batch[0], content: 'API key: private-data' }, batch[1]] }, read)).resolves.toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('授权后的配对共享已核验的冻结来源、单次摘要额度与策略章节', async () => {
    const read = vi.fn(async () => emptyCompressionStrategyStore())
    const result = await prepareAutomaticExperiment(fixture, read)
    expect(result?.frozen.branch.base).toEqual(fixture.source)
    expect(result?.choice.strategy).toBe('baseline-v1')
    expect(result?.baselineLimit).toBe(300)
    expect(result?.candidateLimit).toBe(255)
    expect(result?.candidatePrompt).toContain('Do not change line 7.')
    expect(sameCompactionOriginal(result!.frozen, batch.map(item => ({ ...item })))).toBe(true)
    expect(sameCompactionOriginal(result!.frozen, [{ ...batch[0], content: 'Changed' }, batch[1]])).toBe(false)
    expect(read).toHaveBeenCalledOnce()
  })

  it('读取策略期间作品切换，快照失去使用资格', async () => {
    let current = true
    const read = vi.fn(async () => { current = false; return emptyCompressionStrategyStore() })
    await expect(prepareAutomaticExperiment({ ...fixture, isCurrent: () => current }, read)).resolves.toBeNull()
  })
})
