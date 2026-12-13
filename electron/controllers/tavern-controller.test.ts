import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { commitTavern } from './tavern-controller'

const state = vi.hoisted(() => ({ root: '', token: '', name: '', resolved: '', read: vi.fn(), close: vi.fn() }))
// 此处只连临时酒馆库。作品库的事务、回执和并发改稿由 draft-write-service.test 覆盖。
vi.mock('../database', () => ({ getProjectDb: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../security/ipc-guard', () => ({ guardedHandle: vi.fn() }))
vi.mock('../services/project-write-scope', () => ({ captureProjectWriteScope: () => ({ projectPath: state.root, token: state.token }) }))
vi.mock('../agent-context/pilot-project', () => ({ capturePilotProject: vi.fn(), pilotProjectIdentity: () => 'book' }))
vi.mock('../utils/config-utils', () => ({ getProjectDataDir: () => state.root }))
vi.mock('../repositories/character-repository', () => ({ CharacterRepository: {
  getByUid: (uid: string) => uid === 'captain' && state.name ? { name: state.name, uid, background: '未来身份',
    notes: '[VOICE:船主]\n{"tone":["冷静","终局"],"topWords":["秘密"],"sampleLines":["未来"]}' } : null,
} }))
vi.mock('../repositories/project-core-repository', () => ({ ProjectCoreRepository: { getCharacterPlanning: () => ({
  antagonist: { status: 'planned', detail: '未来身份' }, romance: { status: 'none' }, protagonistRomances: [],
}) } }))
vi.mock('../services/memory-source-sqlite', () => ({ captureSqliteMemorySource: () => ({
  scope: () => ({ projectId: 'book', storyBranchId: 'main', sourceWatermark: 5, connectionToken: state.token }),
}) }))
vi.mock('../story-memory/project', () => ({ openProjectStoryMemory: () => ({
  isEnabled: () => true, close: state.close, resolveCharacter: () => state.resolved,
}) }))
vi.mock('../story-memory/context', () => ({ readStoryMemoryContext: state.read }))

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'tavern-'))
  state.token = 'first'
  state.name = '船主'
  state.resolved = 'captain'
  state.read.mockReset().mockResolvedValue('桥已断')
})
afterEach(() => rmSync(state.root, { recursive: true, force: true }))

const create = { type: 'create', setup: { characterUid: 'captain', chapter: 28, place: '渡口', author: '信使', goal: '开船', budget: 3 } } as const
const send = { type: 'send', revision: 0, text: '开船吗？', kind: 'speech', modelId: 'm' } as const

it('只取本人章首证据、声音标签和明确否定项，资料变化使生成失效', async () => {
  const scope = { projectPath: state.root, writeToken: 'first' }
  const { table: { id } } = await commitTavern(scope, create)
  const { table, context } = await commitTavern(scope, { ...send, id })
  expect(state.read).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 27,
    { ...scope, characterName: '船主', povEntityId: 'captain' })
  expect(context).toMatchObject({ tone: ['冷静'], evidence: '桥已断', rules: { noNovelRomance: true } })
  expect(JSON.stringify(context)).not.toMatch(/未来|终局|秘密/)
  state.read.mockResolvedValue('桥未断')
  const answer = { type: 'answer', id, revision: 1, taskId: table.turns[0].taskId!, reply: '走吧' } as const
  await expect(commitTavern(scope, answer)).rejects.toThrow()
  state.name = '老周'
  state.resolved = 'another'
  const retry = await commitTavern(scope, { type: 'retry', id, revision: 1, modelId: 'small' })
  expect(retry.context).toMatchObject({ name: '老周', evidence: '' })
  state.name = ''
  await expect(commitTavern(scope, { type: 'retry', id, revision: 2, modelId: 'small' })).rejects.toThrow()
  await expect(commitTavern(scope, { type: 'skip', id, revision: 2 })).resolves.toBeDefined()
})

it('拒绝跨作品请求和读取证据期间同路径换库，原桌仍可恢复', async () => {
  const scope = { projectPath: state.root, writeToken: 'first' }
  await expect(commitTavern({ ...scope, projectPath: 'other' }, create)).rejects.toThrow()
  const { table: { id } } = await commitTavern(scope, create)
  state.read.mockImplementationOnce(() => { state.token = 'second'; return '' })
  await expect(commitTavern(scope, { ...send, id })).rejects.toThrow()
  const resumed = await commitTavern({ ...scope, writeToken: 'second' }, { ...send, id })
  expect(resumed.table.calls).toBe(1)
})
