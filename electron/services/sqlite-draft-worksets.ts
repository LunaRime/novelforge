import { fileRevision } from '../../src/core'
import { capturePilotProject, pilotProjectIdentity } from '../agent-context/pilot-project'
import { DraftRepository, type DraftMeta } from '../repositories/draft-repository'
import { DraftBranchRepository } from '../repositories/draft-branch-repository'
import { projectEditorDraftWorkset } from '../story-memory/draft-worksets'
import { logger } from '../utils/logger'

function draftRevision(draft: DraftMeta): string {
  return fileRevision(JSON.stringify([draft.id, draft.updatedAt, draft.contentHash]))
}

/** 只读取当前已提交的草稿。修稿、归档与定稿回执均从已落盘的业务行派生。 */
export function updateSqliteDraftWorkset(draftId: number): void {
  try {
    const project = capturePilotProject()
    const { root, db } = project
    if (!root || !db || db.inTransaction) return
    const projectId = pilotProjectIdentity(project)
    if (!projectId) return
    // 锁住当前源库版本，多个进程同时写稿时不会在新快照后补写旧快照。
    db.transaction(() => {
      const draft = DraftRepository.getFull(draftId)
      if (!draft) return
      const revision = draftRevision(draft)
      const branchClosed = draft.branchId !== null && DraftBranchRepository.get(draft.branchId)?.status !== 'active'
      projectEditorDraftWorkset(root, projectId, { kind: 'sqlite', id: String(draft.id),
        branch: draft.branchId === null ? 'main' : `draft-branch:${draft.branchId}`, revision,
        title: `第 ${draft.chapterNumber} 章 · V${draft.version}`, content: draft.content,
        receiptId: `sqlite-draft:${draft.id}:${revision}`,
        closed: branchClosed || draft.status === 'finalized' || draft.status === 'archived' })
    }).immediate()
  } catch {
    // 原业务写入已提交，临时快照更新失败时保留原回执。
    logger.warn('StoryMemory', 'SQLite 草稿临时工作集暂未更新')
  }
}
