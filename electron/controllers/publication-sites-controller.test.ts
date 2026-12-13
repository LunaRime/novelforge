import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { siteCommand } from './publication-sites-controller'
import { readSite, SiteFailure } from '../services/publication-network'
import { parseSite, resolveSite } from '../services/publication-feed'

const state = vi.hoisted(() => ({ root: '', token: '' }))
// 此处使用临时来源库。作品正文和修稿事务在 draft-write-service.test 中单独验证。
vi.mock('../repositories/draft-repository', () => ({ DraftRepository: {} }))
vi.mock('../repositories/revision-repository', () => ({ RevisionRepository: {} }))
vi.mock('electron', () => ({ app: { getPath: () => state.root } }))
vi.mock('../security/ipc-guard', () => ({ guardedHandle: vi.fn() }))
vi.mock('../services/project-write-scope', () => ({ captureProjectWriteScope: () => ({ projectPath: state.root, token: state.token }) }))
vi.mock('../agent-context/pilot-project', () => ({ capturePilotProject: vi.fn(), pilotProjectIdentity: () => 'book' }))
vi.mock('../utils/config-utils', () => ({ getProjectDataDir: () => state.root }))
vi.mock('../repositories/publication-repository', () => ({ PublicationRepository: { getAll: () => [] } }))
vi.mock('../services/publication-network', async original => ({ ...await original<typeof import('../services/publication-network')>(), readSite: vi.fn() }))

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'nf-site-controller-'))
  state.token = 'first'
  vi.useFakeTimers()
  vi.mocked(readSite).mockReset()
})
afterEach(() => { vi.useRealTimers(); rmSync(state.root, { recursive: true, force: true }) })

const feed = (count: number) => ({ snapshot: parseSite(JSON.stringify([{}, { ncode: 'N0001A', title: '书', writer: '作者',
  general_lastup: '2026-01-01', general_all_no: count }]), resolveSite('N0001A')), validators: { etag: 'abc', modified: undefined } })

async function follow() {
  const scope = { projectPath: state.root, writeToken: state.token }
  expect(await siteCommand(scope, { type: 'poll' })).toEqual({ notices: [] })
  vi.mocked(readSite).mockResolvedValueOnce(feed(2))
  const result = await siteCommand(scope, { type: 'preview', address: 'N0001A' })
  const saved = await siteCommand(scope, { type: 'subscribe', id: result.preview!.id })
  expect(saved.notices).toEqual([])
  return { scope, id: saved.sites![0].id }
}

it('首次关注不提醒，休眠后补查，话数只提醒一次，304 保留旧快照', async () => {
  const { scope, id } = await follow()
  vi.mocked(readSite).mockResolvedValueOnce(feed(3)).mockResolvedValueOnce(feed(3)).mockResolvedValueOnce(null)
  vi.advanceTimersByTime(3600000)
  expect((await siteCommand(scope, { type: 'poll' })).notices).toEqual(['书'])
  expect((await siteCommand(scope, { type: 'refresh', id })).notices).toEqual([])
  const result = await siteCommand(scope, { type: 'refresh', id })
  expect(result.sites![0]).toMatchObject({ episodes: 3, etag: 'abc' })
  expect(readSite).toHaveBeenCalledTimes(4)
})

it('限频跨连接保留，暂停和解绑停止任务', async () => {
  const { scope, id } = await follow()
  vi.mocked(readSite).mockRejectedValueOnce(new SiteFailure('limited', Date.now() + 7200000))
  await siteCommand(scope, { type: 'refresh', id })
  state.token = scope.writeToken = 'reopen'
  vi.advanceTimersByTime(3600000)
  await siteCommand(scope, { type: 'poll' })
  await siteCommand(scope, { type: 'pause', id })
  vi.advanceTimersByTime(7200000)
  await siteCommand(scope, { type: 'poll' })
  expect(readSite).toHaveBeenCalledTimes(2)
  expect((await siteCommand(scope, { type: 'remove', id })).sites).toEqual([])
})

it('网络返回前同路径换库，旧回执不能写入新会话', async () => {
  const { scope, id } = await follow()
  vi.mocked(readSite).mockImplementationOnce(async () => { state.token = 'next'; return feed(4) })
  await expect(siteCommand(scope, { type: 'refresh', id })).rejects.toThrow('stale-site-project')
  const result = await siteCommand({ ...scope, writeToken: state.token }, { type: 'open' })
  expect(result.sites![0].episodes).toBe(2)
})

it('手动与自动刷新重叠时只请求一次，保留先发检查的更新', async () => {
  const { scope, id } = await follow()
  vi.advanceTimersByTime(3600000)
  let finish!: (value: ReturnType<typeof feed>) => void
  vi.mocked(readSite).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = siteCommand(scope, { type: 'poll' })
  await siteCommand(scope, { type: 'refresh', id })
  finish(feed(5))
  expect((await pending).notices).toEqual(['书'])
  expect(readSite).toHaveBeenCalledTimes(2)
})

it('番茄单章和阅文稿包以同号分站建档，重开须重新核对稿件才能续传', async () => {
  const { pullCommand } = await import('./publication-pull-controller')
  const scope = { projectPath: state.root, writeToken: state.token }
  const manual = { type: 'manual', site: 'fanqie', status: 'published', work: '7777777777777777777',
    title: '渡口', author: '甲', chapters: Array.from({ length: 51 }, (_, i) => ({
      number: i + 1, title: '章', content: '章节' + i,
    })) } as const
  const { catalog, session } = await pullCommand(scope, manual)
  const start = await pullCommand(scope, { type: 'start', session: session!, approved: true, ids: catalog!.chapters.map(c => c.id) })
  const id = start.job!.id
  expect((await pullCommand(scope, { type: 'step', id, session })).job?.cursor).toBe(50)
  state.token = scope.writeToken = 'again'
  expect((await pullCommand(scope, { type: 'step', id, session })).issue).toBe('permission')
  const other = await pullCommand(scope, { ...manual, site: 'yuewen' })
  expect((await pullCommand(scope, { type: 'step', id, session: other.session })).issue).toBe('identity')
  const yue = await pullCommand(scope, { type: 'start', session: other.session!, approved: true, ids: ['1'] })
  await pullCommand(scope, { type: 'step', id: yue.job!.id, session: other.session })
  const again = await pullCommand(scope, manual)
  const { shelf } = await pullCommand(scope, { type: 'step', id, session: again.session })
  expect(shelf?.versions).toHaveLength(52)
  const versions = shelf!.versions.filter(row => row.entry.chapter === 1)
  expect(versions).toHaveLength(2)
  expect((await pullCommand(scope, { type: 'import', ids: versions.map(row => row.id) })).issue).toBe('permission')
  expect((await pullCommand(scope, { type: 'read', id: versions[0].id })).body).toBe('章节0')
  await pullCommand(scope, { type: 'logout', session: again.session! })
})
