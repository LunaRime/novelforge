// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { StoryMemoryFactView } from '../../../core/domain/story-memory'
import { t } from '../../../shared/locale'
import type { StoryMemoryStatusView } from '../../../shared/story-memory-ipc'
import { useLLMStore } from '../../../stores/llm-store'
import StoryMemoryLedgerPanel from './StoryMemoryLedgerPanel'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), confirm: vi.fn(), log: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock('../../../services/ipc-client', () => ({ ipc: { invoke: mocks.invoke } }))
vi.mock('../../../services/render-logger', () => ({ renderLog: mocks.log }))
vi.mock('../../ui/Confirm', () => ({ confirm: mocks.confirm }))
vi.mock('../../ui/Toast', () => ({ toast: { success: mocks.success, error: mocks.error } }))

const fact: StoryMemoryFactView = {
  memoryId: 'fact', versionId: 'version', key: 'owner', value: '周辞', kind: 'item_ownership', status: 'active', authority: 'machine', storyFromSeq: 1,
  evidence: { quote: '<img onerror="danger()">', startOffset: 2, endOffset: 25 },
  source: { projectId: 'project', storyBranchId: 'main', sourceId: 'chapter', revisionId: 'rev-1', contentHash: 'hash', sourceEventSeq: 1 },
}

const state = (extra: Partial<StoryMemoryStatusView> = {}): StoryMemoryStatusView => ({
  enabled: true, sourceWatermark: 1, facts: [], jobs: [], conflicts: [], legacy: [], hierarchy: [], ...extra,
})

let root: Root
let container: HTMLElement

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }) })
beforeEach(() => {
  mocks.invoke.mockReset()
  mocks.confirm.mockReset().mockResolvedValue(true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
})

async function click(label: string, host: ParentNode = document) {
  const button = Array.from(host.querySelectorAll('button')).find(node => node.textContent === label)
  expect(button, label).toBeDefined()
  await act(async () => { button?.click() })
}

async function open(scopeKey = 'scope', fileToken?: string) {
  await act(async () => { root.render(<StoryMemoryLedgerPanel scopeKey={scopeKey} fileToken={fileToken} />) })
  await click(t('memoryLedger.title'), container)
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).toBeTruthy()
  return dialog!
}

it('显式确认后启用账本，提取须另行操作并使用摘要模型', async () => {
  let enabled = false
  mocks.invoke.mockImplementation(async (channel: string) => {
    if (channel === 'memory-v2:status') return state({ enabled })
    if (channel === 'memory-v2:sync') return true
    if (channel === 'memory-v2:enable') { enabled = true; return true }
    if (channel === 'memory-v2:run') return { status: 'committed' }
  })
  const lookup = vi.spyOn(useLLMStore.getState(), 'getModelForPurpose').mockReturnValue('summary-model')
  const dialog = await open('file-scope', 'current-file-token')
  expect(dialog.textContent).toContain(t('memoryLedger.optIn'))
  mocks.confirm.mockResolvedValueOnce(false)
  await click(t('memoryLedger.enable'), dialog)
  expect(mocks.invoke).not.toHaveBeenCalledWith('memory-v2:enable', expect.anything())
  await click(t('memoryLedger.enable'), dialog)
  expect(mocks.invoke).toHaveBeenCalledWith('memory-v2:enable', 'current-file-token')
  expect(mocks.invoke).not.toHaveBeenCalledWith('memory-v2:run', expect.anything(), expect.anything())
  await click(t('memoryLedger.update'), dialog)
  expect(lookup).toHaveBeenCalledWith('summarize')
  expect(mocks.invoke).toHaveBeenCalledWith('memory-v2:run', 'current-file-token', 'summary-model')
  expect(dialog.textContent).toContain(t('memoryLedger.jobCommitted'))
})

it('先展示两份原文证据再提交冲突选择，证据以文本渲染', async () => {
  const candidate = { ...fact, status: 'disputed' as const, versionId: 'candidate', value: '林昭' }
  mocks.invoke.mockImplementation(async (channel: string) => {
    if (channel === 'memory-v2:status') return state({ facts: [fact], conflicts: [{ candidate, current: fact }] })
    if (channel === 'memory-v2:sync') return true
    if (channel === 'memory-v2:resolve') return true
  })
  const dialog = await open()
  expect(mocks.invoke.mock.calls.slice(0, 3)).toEqual([['memory-v2:status', undefined], ['memory-v2:sync', undefined], ['memory-v2:status', undefined]])
  expect(dialog.textContent).toContain(fact.evidence.quote)
  expect(dialog.querySelector('img')).toBeNull()
  expect(dialog.textContent).toContain(candidate.value)
  expect(dialog.textContent).toContain('rev-1')
  await click(t('memoryLedger.acceptCandidate'), dialog)
  expect(mocks.invoke).toHaveBeenCalledWith('memory-v2:resolve', 'candidate', 'accept-candidate', undefined)
  expect(dialog.textContent).toContain(t('memoryLedger.conflictSaved'))
})

it('人物卡按身份读取证据并沿用裁决，按章切换时使用选定视角', async () => {
  const candidate = { ...fact, status: 'disputed' as const, versionId: 'candidate' }
  mocks.invoke.mockImplementation(async (channel: string, _token?: string, _uid?: string, evidenceScope?: unknown) => {
    if (channel === 'memory-v2:status') return evidenceScope
      ? state({ facts: [{ ...fact, value: '第三章前可见事实' }] })
      : state({ facts: [fact], conflicts: [{ candidate, current: fact }] })
    if (channel === 'memory-v2:sync') return true
    if (channel === 'memory-v2:resolve') return true
  })
  await act(async () => { root.render(<StoryMemoryLedgerPanel scopeKey="book:char-1" characterUid="char-1" />) })
  await click(t('memoryLedger.characterTitle'), container)
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain(fact.evidence.quote)
  expect(dialog.textContent).not.toContain(t('memoryLedger.update'))
  expect(mocks.invoke).toHaveBeenCalledWith('memory-v2:status', undefined, 'char-1')
  expect(mocks.invoke.mock.calls.some(([channel]) => channel === 'memory-v2:run')).toBe(false)
  await click(t('memoryLedger.acceptCandidate'), dialog)
  expect(mocks.invoke).toHaveBeenCalledWith('memory-v2:resolve', candidate.versionId, 'accept-candidate', undefined)
  const chapter = dialog.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(chapter, '3')
    chapter.dispatchEvent(new Event('input', { bubbles: true }))
    dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
  })
  await click(t('memoryLedger.applyChapter'), dialog)
  expect(mocks.invoke).toHaveBeenCalledWith('memory-v2:status', undefined, 'char-1', { targetChapter: 3, useCharacterPov: true })
  expect(dialog.textContent).toContain('第三章前可见事实')
  expect(dialog.textContent).not.toContain(t('memoryLedger.acceptCandidate'))
})

it('切换工作区后旧读取不会覆盖新账本', async () => {
  let finishOld!: (value: StoryMemoryStatusView) => void
  const old = new Promise<StoryMemoryStatusView>(resolve => { finishOld = resolve })
  mocks.invoke.mockImplementation((channel: string, token: string) => {
    if (channel === 'memory-v2:sync') return Promise.resolve(true)
    expect(channel).toBe('memory-v2:status')
    return token === 'old' ? old : Promise.resolve(state({ facts: [{ ...fact, value: '当前作品' }] }))
  })
  await open('old', 'old')
  const dialog = await open('new', 'new')
  await act(async () => { finishOld(state({ facts: [{ ...fact, value: '上一个作品' }] })) })
  expect(dialog.textContent).toContain('当前作品')
  expect(dialog.textContent).not.toContain('上一个作品')
})

it('取消保存不写文件，仅把 JSON 写入系统对话框选中的位置', async () => {
  let destination: string | null = null
  mocks.invoke.mockImplementation(async (channel: string) => {
    if (channel === 'memory-v2:status') return state()
    if (channel === 'memory-v2:sync') return true
    if (channel === 'memory-v2:export') return '{"facts":[]}'
    if (channel === 'dialog:save-file') return destination
    if (channel === 'fs:write-file') return { success: true }
  })
  const dialog = await open()
  await click(t('memoryLedger.export'), dialog)
  expect(mocks.invoke.mock.calls.some(([channel]) => channel === 'fs:write-file')).toBe(false)
  destination = 'D:/chosen/story-memory.json'
  await click(t('memoryLedger.export'), dialog)
  expect(mocks.invoke).toHaveBeenCalledWith('fs:write-file', destination, '{"facts":[]}')
  expect(dialog.textContent).toContain(t('memoryLedger.exported'))
})
