import type { PullCommand, PullResult } from '../../src/shared/publication-pull'
import { DraftRepository } from '../repositories/draft-repository'
import { RevisionRepository } from '../repositories/revision-repository'
import { digest, type ShelfStore } from './publication-shelf'

type Compare = Extract<PullCommand, { type: 'compare' | 'propose' }>

/** 只有作者自己的来源能发起修订。上一次已合并的来源散列才是基线，拉取和创建提案不推进它。 */
export function compareSource(shelf: Pick<ShelfStore, 'version' | 'read'>, cmd: Compare): PullResult {
  const row = shelf.version(cmd.id)
  if (row.book.binding.kind === 'atom') return { issue: 'permission' }
  if (!Number.isSafeInteger(cmd.draftId) || cmd.draftId < 1) return { issue: 'invalid' }
  const draft = DraftRepository.getFull(cmd.draftId)
  if (!draft || ['finalized', 'archived'].includes(draft.status) || digest(draft.content) !== draft.contentHash) return { issue: 'stale' }
  const body = shelf.read(row.hash)
  const ref = 'source://' + digest(JSON.stringify([row.book.key, row.entry.id])) + '/'
  const { contentHash: expectedHash, updatedAt: expectedUpdatedAt, id: draftId } = draft
  if (cmd.type === 'compare') {
    const merged = RevisionRepository.listByDraft(draftId).filter(rev =>
      rev.status === 'merged' && rev.mergedToDraftId === draftId && rev.userPrompt.startsWith(ref))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)[0]
    const hash = merged?.userPrompt.slice(ref.length)
    const baseline = hash && /^[a-f0-9]{64}$/.test(hash) ? shelf.read(hash) : undefined
    return { body, comparison: { draftId, expectedHash, expectedUpdatedAt, local: draft.content, baseline,
      conflict: baseline !== undefined && draft.content !== baseline && body !== baseline && draft.content !== body } }
  }
  if (cmd.expectedHash !== expectedHash || cmd.expectedUpdatedAt !== expectedUpdatedAt || body === draft.content) return { issue: 'stale' }
  const operationId = digest(JSON.stringify([ref, row.hash, draftId, expectedHash, expectedUpdatedAt]))
  const proposalId = RevisionRepository.create({ baseDraftId: draftId, revisionIndex: 0, revisionType: 'refine',
    userPrompt: ref + row.hash, content: body, wordCount: body.replace(/\s/g, '').length,
    source: { operationId, expectedHash, expectedUpdatedAt } })
  return { proposalId }
}
