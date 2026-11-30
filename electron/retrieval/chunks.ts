import { createHash } from 'node:crypto'
import { hasIdentity, isEventSequence, type StorySourceRevision } from '../../src/core'
import { estimateTokensHeuristic } from '../../src/services/agent/token-budget'

export const RETRIEVAL_CHUNKER_VERSION = 'paragraph-utf16-v1'
const MAX_CHUNK_TOKENS = 600
const MAX_CHUNK_LENGTH = 1800
const OVERLAP_TOKENS = 80
const STEP_BOUNDARIES = new Set(['。', '！', '？', '.', '!', '?', '；', ';'])

export interface RetrievalDocument extends StorySourceRevision {
  kind: 'chapter' | 'fact' | 'setting' | 'external_reference'
  title: string
  locator: string
  authority: 'accepted' | 'machine' | 'confirmed' | 'manual' | 'external'
  text: string
  storySeq?: number
  storyFromSeq: number
  storyToSeq?: number
  revealedAtSeq?: number
  povId?: string
  planned?: boolean
  entityIds?: readonly string[]
}

export interface IndexedRetrievalChunk extends RetrievalDocument {
  chunkId: string
  ordinal: number
  offsetStart: number
  offsetEnd: number
}

export function retrievalContentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 避免偏移落在代理对之间。所有定位均指向原文的 UTF-16 下标。 */
function codePointBoundary(text: string, offset: number): number {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}

function boundedEnd(text: string, start: number): number {
  let low = start + 1
  let high = Math.min(text.length, start + MAX_CHUNK_LENGTH)
  // 比较未修正的下标，最后统一回到字符边界，以保证二分范围一直收缩。
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (estimateTokensHeuristic(text.slice(start, middle)) <= MAX_CHUNK_TOKENS) low = middle
    else high = middle - 1
  }
  return codePointBoundary(text, low)
}

function preferredEnd(text: string, start: number, end: number): number {
  if (end === text.length) return end
  const minimum = start + Math.floor((end - start) * 0.65)
  for (let index = end - 1; index >= minimum; index--) if (text[index] === '\n') return index + 1
  for (let index = end - 1; index >= minimum; index--) if (STEP_BOUNDARIES.has(text[index])) return index + 1
  return end
}

function overlapStart(text: string, start: number, end: number): number {
  let low = Math.max(start + 1, end - 320)
  let high = end - 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (estimateTokensHeuristic(text.slice(middle, end)) <= OVERLAP_TOKENS) high = middle
    else low = middle + 1
  }
  if (estimateTokensHeuristic(text.slice(low, end)) > OVERLAP_TOKENS) return end
  const paragraph = text.indexOf('\n', low)
  if (paragraph >= low && paragraph + 1 < end && paragraph - low <= 28) return paragraph + 1
  return Math.max(start + 1, codePointBoundary(text, low))
}

/** 固定分块版本、来源身份和有序序号。反复导入同一 revision 产生同样的 chunk ID。 */
export function chunkRetrievalDocument(document: RetrievalDocument): IndexedRetrievalChunk[] {
  if (![document.projectId, document.storyBranchId, document.sourceId, document.revisionId, document.locator].every(hasIdentity)
    || !isEventSequence(document.sourceEventSeq) || !isEventSequence(document.storyFromSeq)
    || document.contentHash !== retrievalContentHash(document.text)) return []
  const chunks: IndexedRetrievalChunk[] = []
  for (let start = 0; start < document.text.length;) {
    const end = preferredEnd(document.text, start, boundedEnd(document.text, start))
    const text = document.text.slice(start, end)
    if (text.trim()) {
      const ordinal = chunks.length
      const identity = [RETRIEVAL_CHUNKER_VERSION, document.projectId, document.storyBranchId, document.sourceId, document.revisionId, ordinal]
      chunks.push({ ...document, chunkId: retrievalContentHash(JSON.stringify(identity)), ordinal, offsetStart: start, offsetEnd: end, text })
    }
    if (end === document.text.length) break
    start = overlapStart(document.text, start, end)
  }
  return chunks
}
