// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { t } from '../../../shared/locale'
import type { ManualCompactionView } from '../../../services/agent/manual-compaction'
import ManualCompactionCard from './ManualCompactionCard'

const state = vi.hoisted(() => ({
  manualCompaction: null as ManualCompactionView | null,
  applyManualCompaction: vi.fn(async () => {}),
  cancelManualCompaction: vi.fn(),
  generating: false,
}))
vi.mock('../../../stores/agent-store', () => ({
  useAgentStore: (selector: (value: typeof state) => unknown) => selector(state),
}))

describe('手动压缩卡片', () => {
  it('显示待确认的摘要和预算，允许应用或取消', async () => {
    state.manualCompaction = {
      id: 'candidate', conversationId: 'chat', stage: 'preview',
      details: { summary: '缩短的摘要', before: 100, after: 30, count: 2, missing: ['林晚'], cost: 0.01 },
    }
    const element = document.createElement('div')
    const root = createRoot(element)
    try {
      act(() => root.render(<ManualCompactionCard conversationId="chat" />))
      expect(element.textContent).toContain('缩短的摘要')
      expect(element.textContent).toContain('100')
      expect(element.textContent).toContain('30')
      expect(element.textContent).toContain('$0.0100')
      expect(element.querySelector('li')?.textContent).toBe('林晚')
      const buttons = [...element.querySelectorAll('button')]
      await act(async () => { buttons.find(button => button.textContent === t('ccr.commandApply'))?.click() })
      act(() => { buttons.find(button => button.textContent === t('common.cancel'))?.click() })
      expect(state.applyManualCompaction).toHaveBeenCalledOnce()
      expect(state.cancelManualCompaction).toHaveBeenCalledOnce()
    } finally {
      act(() => root.unmount())
    }
  })
})
