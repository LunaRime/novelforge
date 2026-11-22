import { hasIdentity, hasSourceRevision, isEventSequence } from '../domain/source-identity'
import type { LocatedRetrievalCandidate, RetrievalCandidatePort, RetrievalCandidateRequest } from '../ports/retrieval'
import { admitsRetrievalCandidate } from '../retrieval/evidence-scope'

/** 复核适配器返回的证据来源，越界候选不会占用组装预算。 */
export async function collectRetrievalCandidates(
  request: RetrievalCandidateRequest,
  port: RetrievalCandidatePort,
): Promise<LocatedRetrievalCandidate[]> {
  if (!hasIdentity(request.generationId) || !hasIdentity(request.query)
      || !isEventSequence(request.maxCandidates) || request.maxCandidates === 0) return []

  // 固定代际和作用域，调用方在读取期间推进水位时，本次检索仍按原快照筛选。
  const snapshot = { ...request, scope: { ...request.scope } }
  const candidates = await port.readCandidates(snapshot)
  return candidates.filter(candidate =>
    candidate.generationId === snapshot.generationId && admitsRetrievalCandidate(snapshot.scope, candidate)
    && hasSourceRevision(candidate) && hasIdentity(candidate.chunkId) && hasIdentity(candidate.locator)
    && isEventSequence(candidate.offsetStart) && isEventSequence(candidate.offsetEnd)
    && candidate.offsetEnd > candidate.offsetStart
    && typeof candidate.text === 'string' && candidate.offsetEnd - candidate.offsetStart === candidate.text.length,
  ).slice(0, snapshot.maxCandidates)
}
