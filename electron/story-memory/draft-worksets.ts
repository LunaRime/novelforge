import { fileRevision } from '../../src/core'
import { logger } from '../utils/logger'
import { withEnabledStoryMemory } from './project'
import { memoryWorksetSourceHash, type MemoryWorksetSnapshot } from './worksets'

type EditorDraftProjection = {
  kind: 'file' | 'sqlite'
  id: string
  branch: string
  revision: string
  content: string
  title: string
  closed?: boolean
  /** 仅填写已由文件提交日志或修稿仓储确认过的标识。 */
  receiptId?: string
  base?: { id: string; revision: string; content: string }
}

/** 从真实工作稿建立独立任务。正文及模型输出不参与正式事实账本。 */
export function projectEditorDraftWorkset(projectPath: string, projectId: string, draft: EditorDraftProjection): void {
  try {
    withEnabledStoryMemory(projectPath, projectId, memory => {
      const store = memory.worksets()
      store.invalidateOtherDraftRevisions(draft.branch, draft.id, draft.closed ? null : draft.revision)
      // 独立编辑器没有聊天窗口，用有前缀的稳定编辑会话身份隔离两类任务。
      const scope = { projectId, storyBranchId: draft.branch, conversationId: `${draft.kind}-editor:${draft.id}`,
        conversationBranchId: draft.branch, taskId: draft.id }
      const contentHash = fileRevision(draft.content)
      const snapshot: MemoryWorksetSnapshot = { goal: (draft.title.trim() || draft.id).slice(0, 2_000), constraints: [],
        sources: [{ kind: 'draft', sourceId: draft.id, revisionId: draft.revision, contentHash }],
        receipts: draft.receiptId ? [{ kind: 'draft', receiptId: draft.receiptId }] : [], nextSteps: [], unresolved: [] }
      if (draft.base) snapshot.sources.push({ kind: 'draft', sourceId: draft.base.id, revisionId: draft.base.revision,
        contentHash: fileRevision(draft.base.content) })
      const verifier = {
        sourceCurrent: (source: MemoryWorksetSnapshot['sources'][number]) => !draft.closed && source.kind === 'draft'
          && snapshot.sources.some(candidate => candidate.sourceId === source.sourceId && candidate.revisionId === source.revisionId
            && candidate.contentHash === source.contentHash),
        receiptCurrent: (receipt: MemoryWorksetSnapshot['receipts'][number]) => receipt.kind === 'draft' && receipt.receiptId === draft.receiptId,
      }
      const current = store.readCurrent(scope, verifier)
      const atMs = Date.now()
      if (draft.closed) {
        if (current.status === 'active' || current.status === 'stale') store.archive(current.key, current.revision, atMs)
        return
      }
      if (current.status === 'active' && JSON.stringify(current.snapshot) === JSON.stringify(snapshot)) return
      const key = { ...scope, sourceRevisionSetHash: memoryWorksetSourceHash(snapshot.sources) }
      const expectedRevision = current.status === 'active' || current.status === 'stale' ? current.revision : null
      store.put({ key, snapshot, expectedRevision, atMs }, verifier)
    })
  } catch {
    // 临时投影失败不改变已经提交的正文和文件日志，重新打开工作稿可以补写。
    logger.warn('StoryMemory', '编辑器临时工作集暂未更新')
  }
}
