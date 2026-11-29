import type { MemorySourceReader } from '../services/memory-source-reader'
import type { StoryMemoryRunResult } from '../../src/shared/story-memory-ipc'
import { extractionMessages, parseExtractedFacts } from './extractor'
import type { StoryMemoryRepository } from './repository'
import { openProjectStoryMemory } from './project'

const reconciliations = new Map<string, Promise<void>>()

/** 已启用的文件项目重新打开时补登来源。连接或写锁变动会留到下一次对账。 */
export async function reconcileOpenedFileStoryMemory(reader: MemorySourceReader): Promise<void> {
  const { projectId } = reader.scope()
  const repo = openProjectStoryMemory(reader.projectPath, projectId)
  if (!repo) return
  try { if (repo.isEnabled()) await refreshStoryMemorySources(repo, reader) }
  finally { repo.close() }
}

/** 先吸收已提交回执，再分页对账。主稿发布和记忆库存储失效互不回滚。 */
export function refreshStoryMemorySources(repo: StoryMemoryRepository, reader: MemorySourceReader): Promise<void> {
  const scope = reader.scope()
  const key = JSON.stringify([reader.projectPath, scope.projectId, scope.storyBranchId, scope.connectionToken])
  const active = reconciliations.get(key)
  if (active) return active
  // 定稿后重开会话会启动对账。该会话的后台调度和手动刷新共享这一批，避免争抢文件写锁。
  const work = reconcileSources(repo, reader, scope.storyBranchId).finally(() => reconciliations.delete(key))
  reconciliations.set(key, work)
  return work
}

async function reconcileSources(repo: StoryMemoryRepository, reader: MemorySourceReader, storyBranchId: string): Promise<void> {
  const readReceipts = async () => {
    const events = await reader.listChanges(repo.watermark(storyBranchId), 64)
    for (const event of events) {
      reader.scope()
      if (repo.recordSource(event).status === 'conflict') throw new Error('Conflicting story memory receipt')
    }
  }
  await readReceipts()
  const cursor = repo.scanCursor()
  const page = await reader.reconcile(cursor, 20)
  reader.scope()
  await readReceipts()
  repo.saveScanCursor(cursor, page.next)
  for (const entity of reader.characterIdentities?.() ?? []) {
    repo.upsertEntity(storyBranchId, entity.uid, 'character', entity.name, entity.aliases)
  }
  // 只清理到期的已归档副本，真实正文及会话回执仍由原存储保留。
  repo.worksets().expire(Date.now() - 30 * 24 * 60 * 60 * 1_000)
}

type GenerateMemory = (messages: ReturnType<typeof extractionMessages>) => Promise<string | null>

/** 一次仅领取一章。等待模型期间续租，最终在来源侧写锁中核对原文并提交。 */
export async function runStoryMemoryJob(
  repo: StoryMemoryRepository, reader: MemorySourceReader, generate: GenerateMemory,
  now = Date.now, storySeq?: number,
): Promise<StoryMemoryRunResult> {
  const { storyBranchId } = reader.scope()
  const claim = repo.claim(storyBranchId, now(), storySeq)
  if (!claim) return { status: 'idle' }
  const beat = setInterval(() => {
    try { reader.scope(); repo.renew(claim, now()) } catch { /* 连接切换或磁盘忙，发布时仍会复核。 */ }
  }, 20_000).unref()
  try {
    const text = await reader.readCurrent(claim.source)
    if (text === null) { repo.discard(claim); return { status: 'obsolete' } }
    if (text.length > 160_000) { repo.fail(claim, 'generation_failed', now()); return { status: 'failed' } }
    const response = await generate(extractionMessages(claim.source, text)).catch(() => null)
    if (response === null) { repo.fail(claim, 'generation_failed', now()); return { status: 'failed' } }
    const status = await reader.commitIfCurrent(claim.source, live => {
      const facts = parseExtractedFacts(response, live, claim.source.storySeq, name => repo.resolveCharacter(storyBranchId, name))
      return facts ? repo.publish(claim, live, facts, now()) : 'invalid'
    })
    if (status === 'committed') return { status }
    if (status === 'invalid') { repo.fail(claim, 'invalid_candidate', now()); return { status: 'failed' } }
    repo.discard(claim)
    return { status: 'obsolete' }
  } catch {
    repo.fail(claim, 'source_unavailable', now())
    return { status: 'unavailable' }
  } finally { clearInterval(beat) }
}
