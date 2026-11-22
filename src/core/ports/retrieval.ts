import type { StorySourceRevision } from '../domain/source-identity'
import type { RetrievalCandidate, RetrievalScope } from '../retrieval/evidence-scope'

export interface RetrievalCandidateRequest {
  scope: RetrievalScope
  generationId: string
  query: string
  /** 作用域内最终保留的候选数。 */
  maxCandidates: number
}

export type LocatedRetrievalCandidate = RetrievalCandidate & StorySourceRevision & {
  generationId: string
  chunkId: string
  locator: string
  /** 相对于该来源版本的 UTF-16 区间 [起点, 终点)。 */
  offsetStart: number
  offsetEnd: number
  text: string
}

export interface RetrievalCandidatePort {
  /** 在固定代际读取并按优先级返回候选，各通道应在本地候选截断前应用来源作用域。 */
  readCandidates(request: RetrievalCandidateRequest): Promise<readonly LocatedRetrievalCandidate[]>
}
