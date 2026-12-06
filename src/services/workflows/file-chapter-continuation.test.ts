import { expect, test, vi } from 'vitest'
import { generateFileChapterContinuation } from './file-chapter-continuation'
import { t } from '../../shared/locale'

const { request, model, invoke } = vi.hoisted(() => ({ request: vi.fn(), model: vi.fn(), invoke: vi.fn() }))
vi.mock('../llm/request-stream-text', () => ({ requestStreamText: request }))
vi.mock('../../stores/llm-store', () => ({ useLLMStore: { getState: () => ({ getModelForPurpose: model }) } }))
vi.mock('../ipc-client', () => ({ ipc: { invoke } }))

test('uses scoped manuscript and planning context and rejects a cancelled continuation', async () => {
  const run = new AbortController()
  model.mockReturnValue('writer')
  request.mockImplementationOnce(async () => { run.abort(); return 'Late draft' })
  const source = { chapterId: 'ch_12345678', revision: 'source revision' }
  const context = { previous: 'Ending $&', settings: { worldSetting: 'World' }, blueprint: { keyEvents: 'Cross the river' }, contextRevision: 'hash',
    characterRules: { noFinalAntagonist: false, noNovelRomance: false, noRomanceFor: ['向导'] } }
  invoke.mockResolvedValueOnce(context).mockResolvedValueOnce({ context: 'Verified evidence' })
    .mockResolvedValueOnce('Confirmed character evidence')
    .mockResolvedValueOnce({ preferences: ['use short sentences'], revision: 'lesson-revision' })
  await expect(generateFileChapterContinuation({ token: 'session', source, number: 7, title: 'A title', guidance: 'Follow the river' }, run.signal))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(model).toHaveBeenCalledExactlyOnceWith('draft_chapter')
  const [payload, signal] = request.mock.lastCall!
  expect(payload.modelId).toBe('writer')
  expect(signal).toBe(run.signal)
  expect(invoke).toHaveBeenNthCalledWith(1, 'project:file-editor-continuation-context', 'session', 7, source)
  expect(invoke).toHaveBeenNthCalledWith(2, 'retrieval-v2:query', expect.objectContaining({ purpose: 'continue', acceptedThroughSeq: 6 }), 'session')
  expect(invoke).toHaveBeenNthCalledWith(3, 'memory-v2:context', 6, 'session', 'file-characters')
  expect(invoke).toHaveBeenNthCalledWith(4, 'experience:active', 'writing', null, 'session')
  expect(payload.messages[0].content).toContain('use short sentences')
  expect(JSON.parse(payload.messages[1].content)).toEqual({ number: 7, title: 'A title', previous: context.previous,
    settings: context.settings, blueprint: context.blueprint, guidance: 'Follow the river', storyEvidence: 'Verified evidence',
    characterEvidence: 'Confirmed character evidence', characterConstraints: t('characterPlanning.noCharacterRomance').replace('{name}', '向导') })
})

test('文件角色证据迟到时取消续写，不进入模型调用', async () => {
  vi.clearAllMocks()
  const run = new AbortController()
  invoke.mockResolvedValueOnce({ previous: 'Previous', settings: {}, blueprint: {}, contextRevision: 'hash' })
    .mockResolvedValueOnce({ context: 'Citation' })
    .mockImplementationOnce(async () => { run.abort(); return 'Late character evidence' })
  await expect(generateFileChapterContinuation({
    token: 'old-session', source: { chapterId: 'ch_12345678', revision: 'source revision' }, number: 7, title: 'Title', guidance: '',
  }, run.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
})
