import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('./base-command', () => ({ BaseWorkflowCommand: class {} }))
vi.mock('../../ipc-client', () => ({ ipc: { invoke: vi.fn() } }))
vi.mock('../../../stores/project-store', () => ({ useProjectStore: { getState: vi.fn() } }))
vi.mock('../../../stores/llm-store', () => ({ useLLMStore: { getState: vi.fn() } }))
vi.mock('../chapter-workflow', () => ({ parseDraftMeta: vi.fn() }))
vi.mock('../workflow-utils', () => ({ runPostProcessPipeline: vi.fn(), getChapterFinalizeScope: vi.fn(), stripThinkingTags: (s: string) => s }))
import { FinalizeChapterCommand } from './finalize-chapter.command'
import { ipc } from '../../ipc-client'
import { useProjectStore } from '../../../stores/project-store'
import { parseDraftMeta } from '../chapter-workflow'
import { WorkflowWaitingForAuthor } from '../workflow-waiting'

const project = { id: 'project-a', path: '/project-a' }
const proof = { reportId: 'report', authorizationId: 'approval' }
const execute = (withApproval = true) => new FinalizeChapterCommand({ draftPath: 'vela://draft/1', draftContent: '正文', chapterNumber: 1,
  chapterInfo: { title: '标题' } as never, finalizationProof: withApproval ? proof : undefined }).execute({ context: { cancelled: false, data: {} }, callbacks: { log: vi.fn() } } as never)
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(useProjectStore.getState).mockReturnValue({ currentProject: project, refreshFileTree: vi.fn() } as never)
  vi.mocked(parseDraftMeta).mockResolvedValue({ id: 1, chapterNumber: 1 } as never)
  vi.mocked(ipc.invoke).mockResolvedValue({ success: true } as never)
})
test('a rejected commit cannot export or run postprocessing', async () => {
  vi.mocked(ipc.invoke).mockResolvedValue({ success: false, error: 'write failed' } as never)
  await expect(execute()).rejects.toThrow('write failed')
  expect(vi.mocked(ipc.invoke).mock.calls).toEqual([['db:draft-finalize', {
    projectPath: '/project-a', writeToken: undefined, draftId: 1, chapterNumber: 1, expectedContent: '正文', wordCount: 2, review: proof,
    postProcess: expect.arrayContaining([expect.objectContaining({ key: 'kb_import', critical: true })]),
  }]])
})
test('a changed saved body cannot be exported', async () => {
  vi.mocked(ipc.invoke).mockResolvedValue({ success: false, conflict: true, error: 'draft-content-conflict' } as never)
  await expect(execute()).rejects.toThrow()
  expect(vi.mocked(ipc.invoke).mock.calls.map(c => c[0])).toEqual(['db:draft-finalize'])
})
test('Agent 的定稿请求等待作者为指定稿件签收', async () => {
  vi.mocked(ipc.invoke).mockResolvedValueOnce({ content: '正文', status: 'draft' } as never)
    .mockResolvedValueOnce({ snapshot: { content: '正文' } } as never)
  await expect(execute(false)).rejects.toBeInstanceOf(WorkflowWaitingForAuthor)
  expect(vi.mocked(ipc.invoke).mock.calls.map(call => call[0])).toEqual(['db:draft-get-full', 'db:writing-review'])
})
test('project change during draft lookup must stop before writing', async () => {
  vi.mocked(parseDraftMeta).mockImplementationOnce(async () => {
    vi.mocked(useProjectStore.getState).mockReturnValue({ currentProject: { id: 'project-b', path: '/project-b' } } as never)
    return { id: 1, chapterNumber: 1 } as never
  })
  await expect(execute()).rejects.toThrow()
  expect(ipc.invoke).not.toHaveBeenCalled()
})
