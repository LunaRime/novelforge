import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isEventSequence } from '../../src/core'
import { isCharacterUid } from '../../src/shared/character-planning'
import { capturePilotProject } from '../agent-context/pilot-project'
import type { CharacterEvidenceScope, ChapterCharacterContextRequest, StoryMemoryConflictChoice, StoryMemoryRunResult, StoryMemoryStatusView } from '../../src/shared/story-memory-ipc'
import { guardedHandle } from '../security/ipc-guard'
import { captureFileMemorySource } from '../services/memory-source-file'
import type { MemorySourceReader } from '../services/memory-source-reader'
import { captureSqliteMemorySource } from '../services/memory-source-sqlite'
import { openProjectStoryMemory, storyMemoryExists } from '../story-memory/project'
import { readStoryMemoryContext } from '../story-memory/context'
import type { StoryMemoryRepository } from '../story-memory/repository'
import { refreshStoryMemorySources, runStoryMemoryJob } from '../story-memory/worker'
import { getProjectDataDir } from '../utils/config-utils'
import { generateStoryMemoryText } from './llm-controller'

const MAX_LEGACY_BYTES = 2 * 1024 * 1024
const ID = /^[0-9a-f-]{36}$/iu
const DISABLED_STATUS: StoryMemoryStatusView = { enabled: false, sourceWatermark: 0, jobs: [], facts: [], conflicts: [], legacy: [], hierarchy: [] }

/** 文件项目必须提供所属渲染进程的已激活会话，非法 token 不回退普通项目。 */
function sourceFor(senderId: number, create: boolean, token?: string): MemorySourceReader | null {
  if (token === undefined) return captureSqliteMemorySource(create)
  if (typeof token !== 'string' || token.length === 0 || token.length > 160) return null
  // 捕获文件会话本身只核对身份，账本存在后才读取保留库。
  return captureFileMemorySource(senderId, token, true)
}

async function withStoryMemory<T>(senderId: number, token: string | undefined, fallback: T,
  perform: (repo: StoryMemoryRepository | null, source: MemorySourceReader) => T | Promise<T>,
  { create = false, disabled = fallback }: { create?: boolean; disabled?: T } = {}): Promise<T> {
  try {
    if (!create && token === undefined) {
      const { root, db } = capturePilotProject()
      if (root && db?.open && !db.memory && !storyMemoryExists(root)) return disabled
    }
    const source = sourceFor(senderId, create, token)
    if (!source) return fallback
    if (!create && !storyMemoryExists(source.projectPath)) return disabled
    const projectId = source.scope().projectId
    const repo = openProjectStoryMemory(source.projectPath, projectId, create)
    try { return await perform(repo, source) }
    finally { repo?.close() }
  } catch { return fallback }
}

async function importLegacyMemory(repo: StoryMemoryRepository, source: MemorySourceReader): Promise<void> {
  const directory = join(getProjectDataDir(source.projectPath), 'memory')
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!info) return
  if (!info.isDirectory()) throw new Error('Invalid legacy memory directory')
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !/^[^/\\]+\.md$/iu.test(entry.name)) continue
    const path = join(directory, entry.name)
    const stat = await lstat(path)
    if (!stat.isFile()) continue
    if (stat.size > MAX_LEGACY_BYTES) throw new Error('Legacy memory file too large')
    const content = await readFile(path, 'utf8')
    source.scope()
    repo.importLegacy([{ name: entry.name, content }], Date.now())
  }
}

function publishHierarchy(repo: StoryMemoryRepository, source: MemorySourceReader): void {
  const { storyBranchId, sourceWatermark } = source.scope()
  if (sourceWatermark !== repo.watermark(storyBranchId)) return
  const volumes = repo.closedVolumes(storyBranchId, source.volumeRanges?.() ?? [])
  repo.hierarchy().refresh(storyBranchId, sourceWatermark, volumes)
}

async function statusFor(repo: StoryMemoryRepository | null, source: MemorySourceReader, characterUid?: string,
  evidenceScope?: CharacterEvidenceScope): Promise<StoryMemoryStatusView> {
  const { projectId, storyBranchId, sourceWatermark } = source.scope()
  if (!repo?.isEnabled()) return DISABLED_STATUS
  let reconciling = sourceWatermark !== repo.watermark(storyBranchId)
  const facts: StoryMemoryStatusView['facts'] = []
  const conflicts: StoryMemoryStatusView['conflicts'] = []
  const verified = new Map<number, boolean>()
  async function isCurrent(event: number): Promise<boolean> {
    if (!verified.has(event)) {
      const receipt = repo?.sourceEvent(storyBranchId, event)
      verified.set(event, !!receipt && await source.readCurrent(receipt) !== null)
    }
    return verified.get(event) === true
  }
  if (!reconciling) {
    // 先按人物身份查询，再取有限条目，避免其他角色的事实挤掉本人物的来源。
    for (const fact of repo.readFacts({
      projectId, storyBranchId, sourceWatermark, entityId: characterUid, limit: 50,
      acceptedThroughSeq: evidenceScope ? evidenceScope.targetChapter - 1 : Number.MAX_SAFE_INTEGER,
      povEntityId: evidenceScope?.useCharacterPov ? characterUid : undefined,
      characterFactsOnly: evidenceScope !== undefined,
    })) {
      if (await isCurrent(fact.source.sourceEventSeq)) facts.push(fact)
      else reconciling = true
    }
    // 按章视图只展示当时有效的正式证据，冲突裁决仍在当前账本中处理。
    for (const { candidate, current } of evidenceScope ? [] : repo.listConflicts(storyBranchId, 30, characterUid)) {
      if (!await isCurrent(candidate.source.sourceEventSeq)) continue
      const live = current.status === 'active' && await isCurrent(current.source.sourceEventSeq)
      conflicts.push({ candidate, current: live ? current : { ...current, status: 'stale' } })
    }
    // 文件可被编辑器外部修改，游标尚未扫到该章时也不会展示这份旧投影。
    reconciling ||= source.scope().sourceWatermark !== sourceWatermark
  }
  return { enabled: true, sourceWatermark, reconciling, facts: reconciling ? [] : facts,
    jobs: characterUid ? [] : repo.listJobs(storyBranchId, 50) as unknown as StoryMemoryStatusView['jobs'],
    conflicts: reconciling ? [] : conflicts, legacy: characterUid ? [] : repo.listLegacyNames(50),
    hierarchy: reconciling || characterUid ? [] : repo.hierarchy().recent(storyBranchId, 6) }
}

export function registerStoryMemoryController(): void {
  guardedHandle('memory-v2:status', (event, token?: string, characterUid?: string, evidenceScope?: CharacterEvidenceScope) => {
    if (characterUid !== undefined && !isCharacterUid(characterUid)) return null
    if (evidenceScope !== undefined && (!characterUid || !evidenceScope || !isEventSequence(evidenceScope.targetChapter)
      || evidenceScope.targetChapter < 1 || typeof evidenceScope.useCharacterPov !== 'boolean')) return null
    return withStoryMemory(event.sender.id, token, null, (repo, source) => statusFor(repo, source, characterUid, evidenceScope), { disabled: DISABLED_STATUS })
  })
  guardedHandle('memory-v2:enable', (event, token?: string) => withStoryMemory(event.sender.id, token, false, async (repo, source) => {
    if (!repo) return false
    if (repo.isEnabled()) return true
    await importLegacyMemory(repo, source)
    await refreshStoryMemorySources(repo, source)
    source.scope()
    repo.enable()
    return true
  }, { create: true }))
  guardedHandle('memory-v2:sync', (event, token?: string) => withStoryMemory(event.sender.id, token, false, async (repo, source) => {
    if (!repo?.isEnabled()) return false
    await refreshStoryMemorySources(repo, source)
    if (!repo.hierarchy().read(source.scope().storyBranchId, 'book')) publishHierarchy(repo, source)
    return true
  }))
  guardedHandle('memory-v2:run', (event, token?: string, modelId?: string, chapter?: number) => withStoryMemory<StoryMemoryRunResult>(event.sender.id, token,
    { status: 'unavailable' }, async (repo, source) => {
      if (!repo?.isEnabled()) return { status: 'disabled' }
      if (typeof modelId !== 'string' || modelId.length < 1 || modelId.length > 384) return { status: 'model-required' }
      if (chapter !== undefined && (!isEventSequence(chapter) || chapter < 1)) return { status: 'unavailable' }
      await refreshStoryMemorySources(repo, source)
      const result = await runStoryMemoryJob(repo, source, messages => generateStoryMemoryText(modelId, messages), Date.now, chapter)
      if (result.status === 'committed') publishHierarchy(repo, source)
      return result
    }, { disabled: { status: 'disabled' } }))
  guardedHandle('memory-v2:retry', (event, jobId: string, token?: string) => withStoryMemory(event.sender.id, token, false, (repo, source) => {
    return Boolean(repo?.isEnabled() && typeof jobId === 'string' && ID.test(jobId) && repo.retry(source.scope().storyBranchId, jobId, Date.now()))
  }))
  guardedHandle('memory-v2:resolve', (event, candidateId: string, choice: StoryMemoryConflictChoice, token?: string) =>
    withStoryMemory(event.sender.id, token, false, async (repo, source) => {
      if (!repo?.isEnabled() || typeof candidateId !== 'string' || !ID.test(candidateId) || !['keep-current', 'accept-candidate'].includes(choice)) return false
      await refreshStoryMemorySources(repo, source)
      const { storyBranchId, sourceWatermark } = source.scope()
      if (repo.watermark(storyBranchId) !== sourceWatermark) return false
      const candidate = repo.conflictCandidate(source.scope().storyBranchId, candidateId)
      const receipt = candidate && repo.sourceEvent(storyBranchId, candidate.source.sourceEventSeq)
      if (!receipt) return false
      if (choice === 'keep-current') {
        let verified = false
        for (const current of repo.conflictAlternatives(storyBranchId, candidateId)) {
          const existing = repo.sourceEvent(storyBranchId, current.source.sourceEventSeq)
          if (existing && await source.readCurrent(existing) !== null) { verified = true; break }
        }
        if (!verified) return false
      }
      const resolved = await source.commitIfCurrent(receipt, () => repo.resolveConflict(storyBranchId, candidateId, choice, Date.now()))
      if (resolved) publishHierarchy(repo, source)
      return resolved === true
    }))
  guardedHandle('memory-v2:export', (event, token?: string) => withStoryMemory(event.sender.id, token, null, (repo, source) => {
    if (!repo?.isEnabled()) return null
    const { projectId, storyBranchId, sourceWatermark } = source.scope()
    return JSON.stringify({ format: 1, projectId, storyBranchId, sourceWatermark, ...repo.exportLedger(storyBranchId) }, null, 2)
  }))
  guardedHandle('memory-v2:context', (event, precedingChapter: number, token?: string,
    characterScope?: ChapterCharacterContextRequest | 'file-characters') => {
    const fileCharacters = characterScope === 'file-characters'
    // 文件角色读取必须绑定发送窗口已激活的文件会话，不能回退到普通项目。
    if (fileCharacters && (typeof token !== 'string' || !token)) return null
    if (!fileCharacters && characterScope !== undefined && (token !== undefined || !characterScope || typeof characterScope !== 'object'
      || typeof characterScope.projectPath !== 'string' || typeof characterScope.writeToken !== 'string'
      || (characterScope.characterName !== undefined && (typeof characterScope.characterName !== 'string'
        || !characterScope.characterName.trim() || characterScope.characterName.length > 128))
      || (characterScope.povEntityId !== undefined && !isCharacterUid(characterScope.povEntityId)))) return null
    return withStoryMemory(event.sender.id, token, null, (repo, source) => {
      if (!repo?.isEnabled()) return null
      if (characterScope === 'file-characters') {
        if (!token) return null
        return readStoryMemoryContext(repo, source, precedingChapter, { projectPath: source.projectPath, writeToken: token })
      }
      return readStoryMemoryContext(repo, source, precedingChapter, characterScope)
    })
  })
}
