// @vitest-environment jsdom
/**
 * AgentInputBox `+` 菜单 — 工作流命令展开列表
 *
 * 契约：
 * - 工具栏只保留 `+` 一个能力入口（不再有常驻 @ / / 图标按钮）
 * - `+` 菜单第三项「工作流命令」可展开，展开后按来源分组列出内置命令与 Skill
 * - 点击行调用既有 handleSlashSelect：内置命令立即发送 / 命令，Skill 仅插入 `/name `
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

vi.mock(import('../../../services/agent/intent-router'), async (importOriginal) => ({
  ...await importOriginal(),
  getAllSlashCommands: () => [
    { name: 'clear', displayName: '清空对话', description: '清空当前对话', source: 'builtin_command' },
    { name: 'compact', displayName: '压缩会话', description: '压缩旧回合', source: 'builtin_command', takesArgs: true },
    { name: 'novel-writing', displayName: '小说创作', description: '写小说', source: 'skill' },
  ],
  searchSlashCommands: () => [],
}))

import AgentInputBox from './AgentInputBox'
import { useAgentStore } from '../../../stores/agent-store'
import { useLLMStore } from '../../../stores/llm-store'
import { t } from '../../../shared/locale'

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} disconnect() {} }
})

beforeEach(() => {
  document.body.innerHTML = ''
  useAgentStore.setState({ conversations: [], activeConversationId: null, generating: false })
  useLLMStore.setState({ models: [], defaultModelId: null })
})

describe('AgentInputBox + 菜单', () => {
  it('展开工作流命令并选择内置命令', () => {
    const sendMessage = vi.fn()
    useAgentStore.setState({ sendMessage } as never)
    const container = document.createElement('div')
    document.body.appendChild(container)
    act(() => { createRoot(container).render(<AgentInputBox />) })

    // 控制器裁决：按 title 精确定位 + 按钮（container.querySelector('button[title]') 可能选中发送按钮）
    const plus = container.querySelector(`button[title="${t('tip.addContext')}"]`) as HTMLButtonElement
    act(() => { plus.click() })
    const workflowRow = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('工作流命令'))
    act(() => { workflowRow!.click() })

    expect(container.textContent).toContain('清空对话')
    const clearRow = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('/clear'))
    act(() => { clearRow!.click() })
    expect(sendMessage).toHaveBeenCalledWith('/clear')
  })

  it('生成中从命令菜单提交 /compact 时发送命令而非停止回复', () => {
    const sendMessage = vi.fn()
    const cancelGeneration = vi.fn()
    useAgentStore.setState({ sendMessage, cancelGeneration, generating: true })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      act(() => root.render(<AgentInputBox />))
      const plus = container.querySelector<HTMLButtonElement>(`button[title="${t('tip.addContext')}"]`)!
      act(() => plus.click())
      const findButton = (text: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.includes(text))!
      act(() => findButton('工作流命令').click())
      act(() => findButton('/compact').click())
      const submit = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('agent.sendMsg')}"]`)!
      act(() => submit.click())
      expect(sendMessage).toHaveBeenCalledWith('/compact ')
      expect(cancelGeneration).not.toHaveBeenCalled()
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})
