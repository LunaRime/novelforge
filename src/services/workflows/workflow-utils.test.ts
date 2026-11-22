/**
 * workflow-utils 单元测试 — parseMarkdownTable / robustParseJSON / extractAndRepairJSON
 *
 * 历史问题：本文件曾是 parseMarkdownTable 的内联副本（与实现漂移：HEADER_ALIASES 子集、
 * 缺 isCharacter 分支）——改实现不改进测试会误报/漏报。现直接 import 生产模块。
 */
import { describe, it, expect, vi } from 'vitest'
import { LLMRequestBudgetError } from '../../shared/llm-request-budget'
import {
  parseMarkdownTable, robustParseJSON, extractAndRepairJSON, splitCharacterUpdateSections,
  extractThinkingTags, buildThinkingPrefixedOutput, withRetry,
} from './workflow-utils'

it('工作流重试封装收到本地预算拒绝时停止原请求的重试', async () => {
  const execute = vi.fn(async () => { throw new LLMRequestBudgetError('预算超限') })
  const callbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }
  expect(await withRetry(execute, 2, '模型生成', callbacks)).toEqual({ ok: false, error: '预算超限', attempts: 1 })
  expect(execute).toHaveBeenCalledOnce()
})

describe('parseMarkdownTable', () => {
  describe('审稿表格解析 (Bug Fix)', () => {
    it('应正确解析标准 Markdown 审稿表格', () => {
      const input = `| category | severity | quote | description |
|----------|----------|-------|-------------|
| 剧情连贯性 | pass | | 未发现与前文矛盾 |
| 剧情合理性 | error | 他三天前还在京城 | 时间线矛盾 |
| 角色状态 | warning | 张三突然暴怒 | 不符合冷静人设 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(3)
      expect(result![0].category).toBe('剧情连贯性')
      expect(result![0].severity).toBe('pass')
      expect(result![0].description).toBe('未发现与前文矛盾')
      expect(result![1].category).toBe('剧情合理性')
      expect(result![1].severity).toBe('error')
      expect(result![2].severity).toBe('warning')
    })

    it('应处理带说明文字的审稿表格（前导文字）', () => {
      const input = `以下是审稿结果：

| category | severity | description |
|----------|----------|-------------|
| 伏笔完整性 | pass | 无遗漏伏笔 |
| 世界观遵守 | error | 违反灵力设定 |

审稿完毕。`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(2)
      expect(result![1].category).toBe('世界观遵守')
    })

    it('应处理 LLM 直接输出的纯表格（无前缀）', () => {
      const input = `| category | severity | quote | description |
|----------|----------|-------|-------------|
| 角色状态 | pass | | 角色行为一致 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(1)
    })

    it('空输入返回 null', () => {
      expect(parseMarkdownTable('')).toBeNull()
    })

    it('无表格文本返回 null', () => {
      expect(parseMarkdownTable('这是一段纯文本，没有表格')).toBeNull()
    })
  })

  describe('空格分隔表格（LLM 丢失竖线变体）', () => {
    it('应解析空格分隔的角色状态表格', () => {
      const input = `（状态变化的已有角色）
name    location    powerLevel    tags    motivation
苏晚晴    低处驿道（猎户小屋以南）    虚脉淬体完成    虚能操控者    集齐碎片`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(1)
      expect(result![0].name).toBe('苏晚晴')
      expect(result![0].location).toBe('低处驿道（猎户小屋以南）')
      expect(result![0].powerLevel).toBe('虚脉淬体完成')
    })

    it('应解析多行空格分隔表格（尾部缺值补空）', () => {
      const input = `name    location    recentEvents
苏晚晴    低处驿道    猎户小屋中炼化碎片
李雷    低处驿道`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(2)
      expect(result![1].name).toBe('李雷')
      expect(result![1].recentEvents).toBe('')
    })

    it('纯文本正文（首字段非 name 类）不误判为表格', () => {
      expect(parseMarkdownTable('这是一段普通的正文描述 没有表格 结构')).toBeNull()
    })
  })

  describe('splitCharacterUpdateSections', () => {
    it('标准 ### UPDATES/NEW 分段', () => {
      const sections = splitCharacterUpdateSections('### UPDATES\na|b\n### NEW\nc|d')
      expect(sections.map(s => s.label)).toEqual(['UPDATES', 'NEW'])
      expect(sections[0].content).toContain('a|b')
    })

    it('容忍 LLM 变体 [UPDATES（...）— 无 ### 前缀带方括号与中文注释', () => {
      const sections = splitCharacterUpdateSections('[UPDATES（状态变化的已有角色）\nname    location\n苏晚晴    低处驿道\nNEW（新出场角色）\n无    -')
      expect(sections.map(s => s.label)).toEqual(['UPDATES', 'NEW'])
      expect(sections[0].content).toContain('苏晚晴')
    })

    it('正文不含分段标记 → 空数组', () => {
      expect(splitCharacterUpdateSections('这是一段普通文本')).toEqual([])
    })
  })

  describe('蓝图表格解析 (回归测试)', () => {
    it('应正确解析蓝图 Markdown 表格', () => {
      const input = `| 章节号 | 标题 | 定位 | 核心事件 |
|--------|------|------|----------|
| 1 | 穿越 | 开篇 | 主角穿越到异世界 |
| 2 | 觉醒 | 过渡 | 主角觉醒金手指 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(2)
      expect(result![0].chapterNumber).toBe('1')
      expect(result![0].title).toBe('穿越')
      expect(result![1].chapterNumber).toBe('2')
    })

    it('应正确解析英文表头蓝图表格', () => {
      const input = `| chapterNumber | title | purpose | characters |
|--------------|-------|---------|------------|
| 3 | 决战 | 高潮 | 张三,李四 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(1)
      expect(result![0].chapterNumber).toBe('3')
    })
  })

  describe('Markdown 代码块包裹', () => {
    it('应提取 markdown 代码块内的审稿表格', () => {
      const input = `以下是审稿结果：

\`\`\`markdown
| category | severity | description |
|----------|----------|-------------|
| 剧情连贯性 | pass | 章节逻辑清晰 |
\`\`\`

以上为评审意见。`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(1)
      expect(result![0].category).toBe('剧情连贯性')
    })
  })

  describe('多行单元格（P1 修复：单元格内换行不再丢弃后续行）', () => {
    it('第 2 行 description 换行后，后续行仍被解析', () => {
      const input = `| category | severity | description |
|----------|----------|-------------|
| 剧情连贯性 | pass | 未发现与前文矛盾 |
| 剧情合理性 | error | 时间线矛盾：
主角三天前还在京城，却出现在边关 |
| 角色状态 | warning | 不符合冷静人设 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      // 3 行全部保留（历史事故：换行后 break，只剩前 2 行）
      expect(result).toHaveLength(3)
      expect(result![1].description).toContain('时间线矛盾')
      expect(result![2].category).toBe('角色状态')
    })
  })

  describe('转义竖线与分隔行误判（P2 修复）', () => {
    it('\\| 转义竖线不被当作列分隔符', () => {
      const input = `| category | description |
|----------|-------------|
| 世界观 | 规则：灵力\\|魔力双体系 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result![0].description).toBe('规则：灵力|魔力双体系')
    })

    it('数据行描述含 "---" 不触发分隔行兜底误判', () => {
      const input = `| category | severity | description |
|----------|----------|-------------|
| 剧情连贯性 | pass | 章内节奏 --- 无断裂 |`

      const result = parseMarkdownTable(input)
      expect(result).not.toBeNull()
      expect(result).toHaveLength(1)
      expect(result![0].description).toBe('章内节奏 --- 无断裂')
    })
  })
})

describe('robustParseJSON', () => {
  it('字符串值内的撇号不被单引号替换破坏（P1 修复）', () => {
    const input = `{"description": "It's a trap", "name": "don't stop"}`
    const result = robustParseJSON(input, false)
    expect(result).not.toBeNull()
    const obj = result as Record<string, string>
    expect(obj.description).toBe("It's a trap")
    expect(obj.name).toBe("don't stop")
  })

  it('单引号键与值（模型混用）仍能修复', () => {
    const input = `{ 'name': '张三', 'score': '8分' }`
    const result = robustParseJSON(input, false)
    expect(result).not.toBeNull()
    const obj = result as Record<string, string>
    expect(obj.name).toBe('张三')
  })

  it('大写 ```JSON 与带空格 ``` json 代码块均可提取', () => {
    const upper = "```JSON\n{\"a\": 1}\n```"
    const spaced = "``` json\n{\"b\": 2}\n```"
    expect((robustParseJSON(upper, false) as Record<string, number>).a).toBe(1)
    expect((robustParseJSON(spaced, false) as Record<string, number>).b).toBe(2)
  })
})

describe('extractAndRepairJSON', () => {
  it('大小写/空格变体 fence 均能提取（P2 修复）', () => {
    const upper = "```JSON\n[{\"chapterNumber\": 1}]\n```"
    const spaced = "``` json\n[{\"chapterNumber\": 2}]\n```"
    const r1 = extractAndRepairJSON(upper, true)
    const r2 = extractAndRepairJSON(spaced, true)
    expect(r1.parsed).not.toBeNull()
    expect(r2.parsed).not.toBeNull()
    expect((r1.parsed as Array<Record<string, number>>)[0].chapterNumber).toBe(1)
    expect((r2.parsed as Array<Record<string, number>>)[0].chapterNumber).toBe(2)
  })
})

describe('思考内容展示（issue #34）', () => {
  it('extractThinkingTags 提取 <think> 内容，无标签返回空串', () => {
    expect(extractThinkingTags('<think>先分析人物动机</think>正文')).toBe('先分析人物动机')
    expect(extractThinkingTags('正文')).toBe('')
    expect(extractThinkingTags('')).toBe('')
    // 流式中断：只有开标签也算（与 stripThinkingTags 的容错一致）
    expect(extractThinkingTags('<think>未闭合的推理')).toBe('未闭合的推理')
  })

  it('buildThinkingPrefixedOutput：有思考时前置思考块 + 状态提示', () => {
    const out = buildThinkingPrefixedOutput('<think>推理过程</think>{"genre":"奇幻"}', '配置已应用')
    expect(out).toBe('<think>推理过程</think>\n\n配置已应用')
  })

  it('buildThinkingPrefixedOutput：无思考时仅状态提示（模型未输出思考）', () => {
    expect(buildThinkingPrefixedOutput('{"genre":"奇幻"}', '配置已应用')).toBe('配置已应用')
    expect(buildThinkingPrefixedOutput('', '配置已应用')).toBe('配置已应用')
  })
})
