// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { t } from '../../shared/locale'
import ExperienceLearningPanel from './ExperienceLearningPanel'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('../../services/ipc-client', () => ({ ipc: { invoke } }))
vi.mock('../../stores/llm-store', () => ({ useLLMStore: { getState: () => ({ getModelForPurpose: () => 'summary' }) } }))

it('更换作品时丢弃旧作品的迟到经验结果', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  let finishOld: ((view: unknown) => void) | undefined
  invoke.mockImplementation(async (name: string, scope: string, token: string) => {
    if (name !== 'experience:list') return null
    expect(scope).toBe('project')
    if (token === 'previous') return new Promise(resolve => { finishOld = resolve })
    return { entries: [], completedTurns: 3, failedTurns: 0, pending: 0 }
  })
  const rootElement = document.createElement('div')
  document.body.append(rootElement)
  const root = createRoot(rootElement)
  await act(async () => root.render(<ExperienceLearningPanel scope="project" scopeKey="1" fileToken="previous" />))
  await act(async () => rootElement.querySelector('button')?.click())
  expect(finishOld).toBeTypeOf('function')
  await act(async () => root.render(<ExperienceLearningPanel scope="project" scopeKey="2" fileToken="current" />))
  await act(async () => rootElement.querySelector('button')?.click())
  await act(async () => finishOld?.({ entries: [], completedTurns: 99, failedTurns: 0, pending: 0 }))
  const stats = t('learningP4.turns').replace('{completed}', '3').replace('{failed}', '0').replace('{pending}', '0')
  expect(document.body.textContent).toContain(stats)
  expect(document.body.textContent).not.toContain('99')
  act(() => root.unmount())
  rootElement.remove()
})
