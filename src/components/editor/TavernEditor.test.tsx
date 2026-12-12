// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openTavern } from '../../../electron/services/tavern-ledger'
import { openTavernTab } from '../../services/open-tavern'
import { t } from '../../shared/locale'
import type { TavernCommand } from '../../shared/tavern'
import { useEditorStore } from '../../stores/editor-store'
import TavernEditor from './TavernEditor'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), generate: vi.fn() }))
vi.mock('../../services/ipc-client', () => ({ ipc: { invoke: mocks.invoke } }))
vi.mock('../../services/llm/request-stream-text', () => ({ requestStreamText: mocks.generate }))
vi.mock('../../services/render-logger', () => ({ renderLog: vi.fn() }))
vi.mock('../ui/Toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../stores/project-store', () => ({ useProjectStore: () => ({ name: '小说', path: '/book', writeToken: 'conn' }) }))
vi.mock('../../stores/llm-store', () => ({ useLLMStore: (select: (state: unknown) => unknown) => select({
  defaultModelId: 'm', models: [{ id: 'm', name: 'Model', protocol: 'openai', purposes: ['generation'], contextWindow: 8192, maxTokens: 512 }],
}) }))

const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
let ledger: ReturnType<typeof openTavern>
const context = { name: '船主', evidence: '', tone: [], sourceHash: 'abc' }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.body.append(host)
  root = createRoot(host)
  ledger = openTavern(':memory:', 'book')
  mocks.invoke.mockImplementation(async (channel, scope, command: TavernCommand | string) => {
    expect(scope).toEqual({ projectPath: '/book', writeToken: 'conn' })
    if (channel === 'tavern:list') return { characters: [{ uid: 'captain', name: '船主' }], tables: ledger.list() }
    if (channel === 'tavern:read' && typeof command === 'string') return ledger.read(command)
    if (channel !== 'tavern:commit' || typeof command === 'string') throw new Error('unexpected')
    const table = ledger.commit(command, context)
    return { table, context: command.type === 'send' || command.type === 'retry' ? context : undefined }
  })
  const store = useEditorStore.getState()
  store.clearTabs()
  store.openFile({ id: 'draft', type: 'chapter', chapterNumber: 28, name: '渡口', content: '未保存', dirty: true })
  store.openFile({ id: 'second', type: 'outline', name: '大纲' })
  store.setActiveTab('draft')
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  ledger.close()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const tab = () => useEditorStore.getState().tabs.at(-1)!
const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)!
const mount = () => act(async () => root.render(<TavernEditor tab={tab()} />))

it('旧会话带入角色并默认当前章，中断后重开重试，关闭回原稿', async () => {
  openTavernTab({ legacyName: '船主', conversationId: 'old' })
  await mount()
  expect(host.querySelector<HTMLInputElement>('[name=chapter]')?.value).toBe('28')
  for (const key of ['author', 'place', 'goal']) host.querySelector<HTMLInputElement>('[name=' + key + ']')!.value = key
  await act(async () => button(t('tavern.create')).click())
  expect(ledger.list()).toHaveLength(1)
  const id = ledger.list()[0].id
  expect(ledger.read(id)).toMatchObject({ conversationId: 'old', characterUid: 'captain', chapter: 28 })
  const input = host.querySelector('textarea')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '开船吗？')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  mocks.generate.mockImplementationOnce((_request, signal: AbortSignal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }))
  await act(async () => button(t('tavern.send')).click())
  await act(async () => button(t('action.stop')).click())
  expect(ledger.read(id).turns[0].status).toBe('pending')
  act(() => root.render(null))
  await mount()
  expect(mocks.generate).toHaveBeenCalledTimes(1)
  mocks.generate.mockResolvedValueOnce('再等等。')
  await act(async () => button(t('action.retry')).click())
  expect(ledger.read(id).turns).toMatchObject([{ text: '开船吗？', reply: '再等等。' }])
  expect(host.textContent).toContain('再等等。')
  useEditorStore.getState().closeTab(tab().id)
  expect(useEditorStore.getState().activeTabId).toBe('draft')
  expect(useEditorStore.getState().tabs[0]).toMatchObject({ dirty: true, content: '未保存' })
})

it('未匹配的旧角色必须手动选卡，不自动绑定第一人', async () => {
  openTavernTab({ legacyName: '已改名', conversationId: 'unmatched' })
  await mount()
  expect(button(t('tavern.create')).disabled).toBe(true)
  expect(ledger.list()).toHaveLength(0)
})
