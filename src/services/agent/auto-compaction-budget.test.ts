import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../../shared/agent-conversation'
import { providerTextInput } from '../../shared/llm-text-input'
import { createChatInputMeter, planAutomaticCompaction } from './auto-compaction-budget'

describe('自动压缩阈值', () => {
  it('在 70% 预备，85% 才压缩，用 55% 计算可保留的历史', () => {
    expect(planAutomaticCompaction(400, 299, 1000, 1200).stage).toBe('normal')
    expect(planAutomaticCompaction(400, 300, 1000, 1200).stage).toBe('prepare')
    expect(planAutomaticCompaction(400, 449, 1000, 1200).stage).toBe('prepare')
    expect(planAutomaticCompaction(400, 450, 1000, 1200)).toEqual({
      stage: 'compact', targetHistoryInput: 150, availableHistoryInput: 800,
    })
  })

  it('必需部分按主进程物理预算判定，允许默认输出预算缩小', () => {
    expect(planAutomaticCompaction(1201, 0, 1000, 1200).stage).toBe('blocked')
    expect(planAutomaticCompaction(1100, 0, 1000, 1200)).toEqual({
      stage: 'compact', targetHistoryInput: 0, availableHistoryInput: 100,
    })
  })
})

describe('首轮消息封套预算', () => {
  it.each(['openai', 'anthropic', 'gemini'] as const)('%s 合计等于厂商输入 JSON 字节数', protocol => {
    const system = '工具规则\n\n项目背景'
    const user = '原任务 "保留"\n和 🙂'
    const history: AgentMessage[] = [
      { id: 'old1', role: 'user', content: '旧任务\n正文📖', createdAt: 1 },
      { id: 'old2', role: 'assistant', content: '旧答复 \\ "引号"', createdAt: 2 },
    ]
    const wire = [
      { role: 'system', content: system },
      ...history.map(({ role, content }) => ({ role, content })),
      { role: 'user', content: user },
    ]
    const meter = createChatInputMeter(protocol, user)
    const total = meter.requiredInput(system) + history.reduce((sum, message) => sum + meter.historyInput(message), 0)
    expect(total).toBe(Buffer.byteLength(JSON.stringify(providerTextInput(protocol, wire))))
  })
})
