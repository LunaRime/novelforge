import { commitDraftContent, commitDraftFinalization } from '../../src/core'
import type { ChapterIndexDatabase, DraftContentWrite, DraftFinalizationInput, DraftFinalizationResult, DraftWriteResult, DraftWriteSnapshot } from '../../src/core'
import type { WritingRangeAction, WritingReviewAction, WritingReviewSnapshot } from '../../src/shared/writing-review-ipc'
import { applyWritingReviewAction, sqliteWritingEvidenceIsCurrent, updateWritingRange, writingEvidenceForProof, writingEvidenceHash, writingFinalizationAllowed } from './writing-review-dossier'
import type { DatabaseChannels } from '../../src/shared/ipc-channels'
import { stripMarkdownUnderline } from '../../src/shared/markdown-underline'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { DraftRepository } from '../repositories/draft-repository'
import { DraftSnapshotRepository } from '../repositories/draft-snapshot-repository'
import { PostProcessRepository } from '../repositories/post-process-repository'
import { t } from '../../src/shared/locale'
import { maybeCreateAutoSnapshot } from './draft-snapshot-service'
import { logger } from '../utils/logger'
import { captureProjectWriteScope } from './project-write-scope'
import { mirrorCurrentSqliteMemoryChapter } from './memory-source-sqlite'
import { updateSqliteDraftWorkset } from './sqlite-draft-worksets'

function autoSnapshot(draftId: number): void {
  try { maybeCreateAutoSnapshot(draftId) }
  catch (error) { logger.warn('Save:Draft', `Auto snapshot failed after content commit: ${String(error)}`) }
}

/** Composition root for the current DB backend; does not switch storage formats. */
export function commitDatabaseDraft(input: DraftContentWrite): DraftWriteResult {
  const db = getProjectDb()
  if (!db) return { success: false, error: 'project-db-not-connected' }
  const result = commitDraftContent(input, {
    atomic: operation => db.transaction(operation)(),
    read: id => DraftRepository.getFull(id),
    snapshot: before => {
      DraftSnapshotRepository.create({ chapterNumber: before.chapterNumber, draftId: before.id,
        branchId: before.branchId, label: '', kind: 'pre-agent', content: before.content,
        contentHash: before.contentHash, wordCount: before.wordCount, createdBy: 'agent' })
    },
    replace: (command, before) => {
      const changed = DraftRepository.applyContentIfUnchanged(command.draftId, before.contentHash,
        before.updatedAt, command.content, command.wordCount)
      return changed.ok ? { success: true } : { success: false, conflict: changed.conflict,
        currentHash: changed.currentHash, currentUpdatedAt: changed.currentUpdatedAt,
        ...(!changed.conflict ? { error: 'draft-not-found' } : {}) }
    },
  })
  if (result.success) {
    updateSqliteDraftWorkset(input.draftId)
    if (input.actor === 'user') autoSnapshot(input.draftId)
  }
  return result
}

function sqliteWritingSnapshot(db: ChapterIndexDatabase, projectPath: string, draft: DraftWriteSnapshot): WritingReviewSnapshot {
  return { target: { projectId: projectPath, branchId: String(draft.branchId ?? 'main'), chapterId: String(draft.chapterNumber),
    draftId: String(draft.id), revision: String(draft.updatedAt) }, content: draft.content, evidenceHash: writingEvidenceHash(db, draft.chapterNumber) }
}

export function databaseWritingRange(scope: { projectPath: string; writeToken?: string }, action: WritingRangeAction) {
  const db = getProjectDb()
  if (!db || !scope || scope.projectPath !== getCurrentProjectPath() || scope.writeToken !== captureProjectWriteScope().token) {
    throw new Error('project-scope-changed')
  }
  return db.transaction(() => updateWritingRange(db, scope.projectPath, action)).immediate()
}

export function databaseWritingReview(scope: { projectPath: string; writeToken?: string; draftId: number }, action: WritingReviewAction) {
  const db = getProjectDb()
  if (!db || !scope || scope.projectPath !== getCurrentProjectPath() || scope.writeToken !== captureProjectWriteScope().token
    || !Number.isSafeInteger(scope.draftId) || scope.draftId < 1) throw new Error('project-scope-changed')
  return db.transaction(() => {
    const draft = DraftRepository.getFull(scope.draftId)
    if (!draft || ['archived','finalized'].includes(draft.status)) throw new Error('draft-not-found')
    if (action?.kind === 'report') {
      const evidence = action.report?.evidence
      if (!Array.isArray(evidence) || evidence.length > 20 || !sqliteWritingEvidenceIsCurrent(db, evidence, draft.chapterNumber)) {
        throw new Error('writing-review-source-changed')
      }
    }
    return applyWritingReviewAction(db, sqliteWritingSnapshot(db, scope.projectPath, draft), action)
  }).immediate()
}

export function commitDatabaseDraftFinalization(
  input: DraftFinalizationInput & { projectPath: string; writeToken?: string },
): DraftFinalizationResult {
  const db = getProjectDb()
  if (!db) return { success: false, error: 'project-db-not-connected' }
  if (!input?.projectPath || input.projectPath !== getCurrentProjectPath()
    || ((input.review !== undefined || input.writeToken !== undefined) && input.writeToken !== captureProjectWriteScope().token)) {
    return { success: false, error: 'project-scope-changed' }
  }
  try {
    const steps = input.postProcess
    if (steps !== undefined && (!input.review || !Array.isArray(steps) || steps.length < 1 || steps.length > 12
      || !steps.every(step => step && typeof step.key === 'string' && /^[a-z_]{1,40}$/.test(step.key)
        && typeof step.label === 'string' && step.label.length <= 160 && typeof step.critical === 'boolean')
      || !steps.some(step => step.key === 'kb_import' && step.critical)
      || new Set(steps.map(step => step.key)).size !== steps.length)) return { success: false, error: 'writing-postprocess-invalid' }
    let postProcessRunId: string | undefined
    const result = commitDraftFinalization(input, {
      atomic: operation => db.transaction(operation).immediate(),
      read: id => DraftRepository.getFull(id),
      canFinalize: draft => {
        const snapshot = sqliteWritingSnapshot(db, input.projectPath, draft)
        if (!writingFinalizationAllowed(db, snapshot, input.review)) return false
        if (!input.review) return true
        if (!sqliteWritingEvidenceIsCurrent(db, writingEvidenceForProof(db, snapshot, input.review), draft.chapterNumber)) return false
        // 已有正式稿不能被新工作流静默覆盖。
        return !db.prepare("SELECT 1 FROM drafts WHERE chapter_number=? AND branch_id IS ? AND status='finalized' AND id<>?")
          .get(draft.chapterNumber, draft.branchId, draft.id)
      },
      markFinalized: (id, wordCount) => {
        const changed = db.prepare(
          "UPDATE drafts SET status='finalized', word_count=?, updated_at=unixepoch()*1000 WHERE id=? AND status NOT IN ('archived','finalized')",
        ).run(wordCount, id).changes === 1
        if (changed) {
          mirrorCurrentSqliteMemoryChapter(input.chapterNumber)
          // 定稿与后处理待办在同一事务出现。崩溃后仍能从正式稿重新执行未完成的步骤。
          if (steps) postProcessRunId = PostProcessRepository.createRun({
            triggerSourceType: 'chapter_finalize', triggerSourceId: String(input.chapterNumber),
            sourceLabel: t('workflow.chapterFinalizeSource').replace('{n}', String(input.chapterNumber)), steps,
          })
        }
        return changed
      },
    })
    if (result.success) {
      updateSqliteDraftWorkset(input.draftId)
      if (!result.alreadyFinalized) autoSnapshot(input.draftId)
    }
    return postProcessRunId ? { ...result, postProcessRunId } : result
  } catch (error) {
    return { success: false, error: String(error) }
  }
}

/** 正式稿只接受显示格式调整。正文比较和写入共用一个事务。 */
type FinalizedUnderlineChannel = DatabaseChannels['db:draft-format-underline']

export function commitDatabaseFinalizedUnderline(
  input: FinalizedUnderlineChannel['args'][0],
): FinalizedUnderlineChannel['return'] {
  const db = getProjectDb()
  if (!db) return { success: false, error: 'project-db-not-connected' }
  if (!input?.projectPath || input.projectPath !== getCurrentProjectPath() ||
      (input.writeToken !== undefined && input.writeToken !== captureProjectWriteScope().token)) {
    return { success: false, error: 'project-scope-changed' }
  }
  if (!Number.isSafeInteger(input.draftId) || input.draftId < 1 || typeof input.content !== 'string' ||
      typeof input.expectedContent !== 'string') return { success: false, error: 'invalid-draft-write' }

  try {
    return db.transaction((): FinalizedUnderlineChannel['return'] => {
      const before = DraftRepository.getFull(input.draftId)
      if (!before) return { success: false, error: 'draft-not-found' }
      if (before.status !== 'finalized') return { success: false, error: 'draft-not-finalized' }
      if (before.content !== input.expectedContent) return { success: false, conflict: true }
      if (before.content === input.content) return { success: true, chapterNumber: before.chapterNumber }
      if (stripMarkdownUnderline(before.content) !== stripMarkdownUnderline(input.content)) {
        return { success: false, error: 'draft-underline-only' }
      }
      const result = DraftRepository.applyContentIfUnchanged(before.id, before.contentHash, before.updatedAt, input.content, before.wordCount)
      if (result.ok) mirrorCurrentSqliteMemoryChapter(before.chapterNumber)
      return result.ok ? { success: true, chapterNumber: before.chapterNumber } : { success: false, conflict: result.conflict }
    })()
  } catch (error) {
    return { success: false, error: String(error) }
  }
}
