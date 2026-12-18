// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../../shared/locale'
import { toast } from '../ui/Toast'
import LearningExperimentSection from './LearningExperimentSection'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('../../services/ipc-client', () => ({ ipc: { invoke } }))

// 真实 Toast 会另建常驻 React 根和延时器，超出本用例的挂载范围。只核对保存反馈。
vi.mock('../ui/Toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const initial = {
  version: 1, localExperience: true, automaticExperienceActivation: false,
  paidExperience: false, paidStrategy: false, dailyLimitUsdMicros: null,
} as const

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.clearAllMocks()
  invoke.mockReset().mockImplementation(async (channel: string, settings?: typeof initial) => {
    if (channel === 'config:get') return { compactionLearning: { enabled: true } }
    if (channel === 'learning-experiment:settings') return {
      settings: settings ?? initial,
      usage: { localDate: '2026-11-30', experienceCalls: 1, strategyCalls: 0, reservedOrSpentUsdMicros: 2000, unpricedCalls: 0, inFlight: false },
    }
    return null
  })
})

afterEach(() => { vi.unstubAllGlobals() })

async function mount() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(<LearningExperimentSection />))
  return { container, unmount: () => { act(() => root.unmount()); container.remove() } }
}

describe('学习设置', () => {
  it('沿用独立授权和真实用量，访问设置不启动任何试验', async () => {
    const { container, unmount } = await mount()
    expect(container.textContent).toContain(t('learningP4.usage').replace('{experience}', '1').replace('{strategy}', '0').replace('{amount}', '0.002'))
    for (const [key, checked] of [
      ['learningP4.local', 'true'], ['learningP4.paidExperience', 'false'], ['learningP4.paidStrategy', 'false'],
    ] as const) {
      const toggle = [...container.querySelectorAll('[role="switch"]')].find(el => el.getAttribute('aria-label') === t(key))
      expect(toggle?.getAttribute('aria-checked')).toBe(checked)
    }
    expect(invoke.mock.calls).toEqual([['learning-experiment:settings']])
    unmount()
  })

  it('提交显式收费授权及金额，关闭另一链保持零调用', async () => {
    const { container, unmount } = await mount()
    const strategy = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
      .find(el => el.getAttribute('aria-label') === t('learningP4.paidStrategy'))!
    act(() => strategy.click())
    const input = container.querySelector('input[type="number"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0.025')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const save = [...container.querySelectorAll('button')].find(el => el.textContent === t('action.save'))!
    await act(async () => save.click())
    expect(invoke).toHaveBeenCalledWith('learning-experiment:settings', {
      ...initial, paidStrategy: true, dailyLimitUsdMicros: 25_000,
    }, initial)
    expect(toast.success).toHaveBeenCalledWith(t('settings.compactionSaved'))
    expect(toast.error).not.toHaveBeenCalled()
    expect(invoke.mock.calls.some(([channel]) => channel === 'learning-experiment:run')).toBe(false)
    unmount()
  })
})
