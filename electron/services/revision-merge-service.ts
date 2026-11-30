import { commitRevisionMerge, type RevisionMergeInput, type RevisionMergeResult } from '../../src/core'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { DraftRepository } from '../repositories/draft-repository'
import { RevisionRepository } from '../repositories/revision-repository'
import { commitDatabaseDraft } from './draft-write-service'
import { updateSqliteDraftWorkset } from './sqlite-draft-worksets'

/** Existing DB backend: nested content/snapshot work remains inside the outer merge transaction. */
export function mergeDatabaseRevision(input: RevisionMergeInput): RevisionMergeResult {
  const db = getProjectDb()
  if (!db) return { success: false, error: 'project-db-not-connected' }
  if (!input || input.projectPath !== getCurrentProjectPath()) return { success: false, error: 'project-scope-changed' }
  try {
    const result = commitRevisionMerge(input, {
      atomic: operation => db.transaction(operation)(),
      draft: id => DraftRepository.getFull(id),
      revision: id => {
        const proposal = RevisionRepository.getFull(id)
        const expected = RevisionRepository.creationBase(id)
        if (!proposal || !expected || proposal.status === 'merged') return proposal
        const base = DraftRepository.getMeta(proposal.baseDraftId)
        if (!base || base.contentHash !== expected.expectedHash || base.updatedAt !== expected.expectedUpdatedAt) return null
        return proposal
      },
      write: (command, before) => commitDatabaseDraft({ draftId: command.draftId,
        content: command.content, wordCount: command.wordCount, actor: 'user',
        expectedHash: before.contentHash, expectedUpdatedAt: before.updatedAt }),
      reviseDraft: (id, wordCount) => db.prepare("UPDATE drafts SET status='revised', word_count=?, updated_at=max(updated_at + 1, ?) WHERE id=? AND status NOT IN ('finalized','archived')").run(wordCount, Date.now(), id).changes === 1,
      mergeRevision: (id, target) => db.prepare("UPDATE revisions SET status='merged', merged_to_draft_id=?, updated_at=unixepoch()*1000 WHERE id=? AND base_draft_id=? AND status='pending'").run(target, id, target).changes === 1,
    })
    // 修稿状态和正文一起提交后再更新工作集，嵌套保存不会提前发布。
    if (result.success) updateSqliteDraftWorkset(input.draftId)
    return result
  } catch (error) {
    return { success: false, error: String(error) }
  }
}
