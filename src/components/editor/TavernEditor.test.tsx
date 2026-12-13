// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openTavernTab } from '../../services/open-tavern'
import { t } from '../../shared/locale'
import type { TavernCommand, TavernTable } from '../../shared/tavern'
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
let table: TavernTable | undefined
const commands: TavernCommand[] = []
const context = { name: '船主', evidence: '', tone: [], sourceHash: 'abc' }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.body.append(host)
  root = createRoot(host)
  // jsdom 只回放 IPC 快照。真实 SQLite 的事务与重开由 Node 契约测试覆盖。
  table = undefined
  commands.length = 0
  mocks.invoke.mockImplementation(async (channel, scope, command: TavernCommand | string) => {
    expect(scope).toEqual({ projectPath: '/book', writeToken: 'conn' })
    if (channel === 'tavern:list') return { characters: [{ uid: 'captain', name: '船主' }], tables: table ? [table] : [] }
    if (channel === 'tavern:read' && command === table?.id) return table
    if (channel !== 'tavern:commit' || typeof command === 'string') throw new Error('unexpected')
    commands.push(command)
    if (command.type === 'create') {
      table = { ...command.setup, name: '船主', id: 'desk', storyBranchId: 'main', turns: [], calls: 0, revision: 0, closed: false }
    } else if (table && command.type === 'send') {
      table = { ...table, revision: 1, calls: 1, turns: [{ id: 'turn', seq: 1, kind: command.kind, text: command.text,
        speaker: '船主', status: 'pending', taskId: 'first', modelId: command.modelId, sourceHash: 'abc', reply: null }] }
    } else if (table && command.type === 'retry') {
      table = { ...table, revision: 2, calls: 2, turns: [{ ...table.turns[0], taskId: 'second' }] }
    } else if (table && command.type === 'answer') {
      table = { ...table, revision: 3, turns: [{ ...table.turns[0], status: 'answered', reply: command.reply }] }
    } else throw new Error('unexpected command')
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
  expect(commands).toMatchObject([{ type: 'create', setup: { conversationId: 'old', characterUid: 'captain', chapter: 28 } }])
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
  expect(table?.turns[0].status).toBe('pending')
  act(() => root.render(null))
  await mount()
  expect(mocks.generate).toHaveBeenCalledTimes(1)
  mocks.generate.mockResolvedValueOnce('再等等。')
  await act(async () => button(t('action.retry')).click())
  expect(commands.slice(1)).toEqual([
    { type: 'send', id: 'desk', revision: 0, kind: 'speech', text: '开船吗？', modelId: 'm' },
    { type: 'retry', id: 'desk', revision: 1, modelId: 'm' },
    { type: 'answer', id: 'desk', revision: 2, taskId: 'second', reply: '再等等。' },
  ])
  expect(host.textContent).toContain('再等等。')
  useEditorStore.getState().closeTab(tab().id)
  expect(useEditorStore.getState().activeTabId).toBe('draft')
  expect(useEditorStore.getState().tabs[0]).toMatchObject({ dirty: true, content: '未保存' })
})

it('未匹配的旧角色必须手动选卡，不自动绑定第一人', async () => {
  openTavernTab({ legacyName: '已改名', conversationId: 'unmatched' })
  await mount()
  expect(button(t('tavern.create')).disabled).toBe(true)
  expect(commands).toHaveLength(0)
})

it('两个走向分别选句，过期预览需确认最新基线，脏草稿不能提交', async () => {
  const { TavernTransferPanel } = await import('./TavernTransferPanel')
  const make = (id: string) => ({ id, chapter: 28, closed: true,
    turns: [{ id, seq: 1, text: id, speaker: id, status: 'skipped' }] }) as unknown as TavernTable
  const scope = { projectPath: '/book', writeToken: 'conn' }
  const draft = { id: 5, version: 2, content: '旧稿', updatedAt: 10, contentHash: 'old' }
  let reads = 0
  mocks.invoke.mockImplementation(async channel => {
    if (channel === 'db:draft-list') return [draft]
    if (channel === 'db:draft-get-full') return ++reads === 1 ? draft : { ...draft, updatedAt: 11, content: '新稿', contentHash: 'new' }
    if (channel === 'tavern:history') return []
    if (channel === 'tavern:transfer') return null
    throw new Error('unexpected')
  })
  await act(async () => root.render(<TavernTransferPanel table={make('child')} parent={make('parent')} scope={scope} back={vi.fn()} />))
  for (const box of host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) act(() => box.click())
  await act(async () => button(t('editor.draft') + ' #5 · v2').click())
  const submit = () => button(t('tavern.proposal'))
  await act(async () => submit().click())
  expect(mocks.invoke).toHaveBeenLastCalledWith('db:draft-get-full', 5)
  expect(mocks.invoke).toHaveBeenCalledWith('tavern:transfer', scope, expect.objectContaining({ excerpt: 'child', keys: ['child/text'] }))
  expect(submit().disabled).toBe(true)
  act(() => button(t('tavern.latest')).click())
  act(() => button(t('tavern.useExcerpt')).click())
  await act(async () => submit().click())
  expect(mocks.invoke).toHaveBeenCalledWith('tavern:transfer', scope, expect.objectContaining({
    excerpt: 'parent', target: { draftId: 5, expectedUpdatedAt: 11, expectedHash: 'new' },
  }))
  act(() => button(t('tavern.latest')).click())
  act(() => useEditorStore.getState().openFile({ id: 'doc:5', docId: 5, type: 'chapter', name: '新稿', dirty: true }))
  expect(submit().disabled).toBe(true)
})
