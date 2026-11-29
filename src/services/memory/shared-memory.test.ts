import { describe, it, expect } from 'vitest'
import { normalizeLegacyCompactionFacts } from '../../shared/conversation-pilot'
import { parseSharedFacts } from './shared-memory'

describe('parseSharedFacts', () => {
  it('从 [可复用事实] 标记后提取逐行事实', () => {
    expect(parseSharedFacts('摘要内容\n\n[可复用事实]\n- 用户偏好爽文节奏\n- 主角名苏晚晴\n'))
      .toEqual(['用户偏好爽文节奏', '主角名苏晚晴'])
  })

  it('无标记时返回空数组', () => {
    expect(parseSharedFacts('纯摘要')).toEqual([])
  })

  it('忽略锚点后的模型说明', () => {
    expect(parseSharedFacts('[可复用事实]\n以下是基于本次对话的事实：\n- 事实A\n- 事实B'))
      .toEqual(['事实A', '事实B'])
  })
})

describe('旧归档经验候选', () => {
  it('按文本去重并限制条数', () => {
    const facts = normalizeLegacyCompactionFacts(['待淘汰', ...Array.from({ length: 50 }, (_, i) => `事实${i}`), '事实49'])
    expect(facts).toHaveLength(50)
    expect(facts[0]).toBe('事实0')
    expect(facts[49]).toBe('事实49')
  })

  it('去除空白和无效内容', () => {
    expect(normalizeLegacyCompactionFacts(['', '  ', null, {}, ' 事实A '])).toEqual(['事实A'])
  })
})
