export const WRITING_REVIEW_POLICY = 1
const SECTION_SIZE = 2_400
const OVERLAP = 320
const MAX_SECTIONS = 32

export interface WritingDraftIdentity {
  projectId: string
  branchId: string
  chapterId: string
  draftId: string
  revision: string
}

export interface ReviewRange { start: number; end: number; hash: string }
export interface ReviewSegment { start: number; end: number; text: string; previous: string }
/** 检索端已经核对来源的摘录及其原文坐标。 */
export interface WritingReviewEvidence {
  chunkId: string
  sourceId: string
  revisionId: string
  contentHash: string
  locator: string
  title: string
  offsetStart: number
  offsetEnd: number
  text: string
}

export interface WritingFinding {
  id: string
  category: string
  severity: 'blocking' | 'suggestion'
  start: number
  end: number
  quote: string
  description: string
  evidenceId?: string
  disposition?: { kind: 'intentional'; reason: string }
}

export interface WritingReview {
  id: string
  target: WritingDraftIdentity
  contentHash: string
  evidenceHash: string
  usedEvidenceManifestHash: string
  evidence: WritingReviewEvidence[]
  contentLength: number
  modelId: string
  policyVersion: number
  ranges: ReviewRange[]
  findings: WritingFinding[]
  failures: { start: number; end: number; reason: 'response' | 'request' | 'budget' }[]
  status: 'incomplete' | 'needs-author' | 'ready'
}

export interface WritingAuthorization {
  id: string
  mode: 'author' | 'automatic'
  rangeId?: string
  target: WritingDraftIdentity
  reportId: string
  revoked: boolean
  contentHash: string
  evidenceHash: string
}

interface ReviewInput {
  reviewId: string
  target: WritingDraftIdentity
  content: string
  modelId: string
  evidenceHash: string
  evidence?: WritingReviewEvidence[]
  fingerprint(text: string): Promise<string>
  inspect(segment: ReviewSegment): Promise<string>
  isCurrent(): boolean
}

function codepointBoundary(text: string, position: number): number {
  const next = text.charCodeAt(position)
  return next >= 0xdc00 && next <= 0xdfff ? position - 1 : position
}

export function writingReviewSegments(content: string): ReviewSegment[] {
  const sections: ReviewSegment[] = []
  for (let start = 0; start < content.length;) {
    const maxEnd = Math.min(content.length, start + SECTION_SIZE)
    const paragraph = content.lastIndexOf('\n\n', maxEnd)
    const end = maxEnd < content.length && paragraph > start + SECTION_SIZE / 2
      ? paragraph + 2 : codepointBoundary(content, maxEnd)
    const contextStart = codepointBoundary(content, Math.max(0, start - OVERLAP))
    // 前段末尾只用于衔接检查。覆盖登记仍使用实审的当前区间。
    sections.push({ start, end, text: content.slice(start, end), previous: content.slice(contextStart, start) })
    if (sections.length > MAX_SECTIONS) break
    start = end
  }
  return sections
}

function parseFindings(raw: string, segment: ReviewSegment, evidenceIds: ReadonlySet<string>): Omit<WritingFinding, 'id'>[] | null {
  let result: unknown
  try { result = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/giu, '')) }
  catch { return null }
  if (!result || typeof result !== 'object' || !('checked' in result) || result.checked !== true
    || !('findings' in result) || !Array.isArray(result.findings) || result.findings.length > 64) return null
  const findings: Omit<WritingFinding, 'id'>[] = []
  for (const candidate of result.findings) {
    if (!candidate || typeof candidate !== 'object') return null
    const { category, severity, quote, description, evidenceId } = candidate as Record<string, unknown>
    if (typeof category !== 'string' || category.length < 1 || category.length > 120
      || (severity !== 'blocking' && severity !== 'suggestion')
      || typeof quote !== 'string' || !quote.trim() || quote.length > 500
      || typeof description !== 'string' || !description.trim() || description.length > 1000) return null
    if (evidenceId !== undefined && evidenceId !== null && (typeof evidenceId !== 'string' || !evidenceIds.has(evidenceId))) return null
    const offset = segment.text.indexOf(quote)
    if (offset < 0 || segment.text.includes(quote, offset + 1)) return null
    const start = segment.start + offset
    findings.push({ category, severity, quote, description, start, end: start + quote.length,
      ...(typeof evidenceId === 'string' ? { evidenceId } : {}) })
  }
  return findings
}

export function reviewCoversFullDraft(ranges: readonly ReviewRange[], contentLength: number): boolean {
  if (!Number.isSafeInteger(contentLength) || contentLength < 1) return false
  let covered = 0
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
      || range.start < 0 || range.start > covered || range.end <= range.start || range.end > contentLength || !range.hash) return false
    covered = Math.max(covered, range.end)
  }
  return covered === contentLength
}

export async function buildDraftReview(input: ReviewInput): Promise<WritingReview> {
  const { content, modelId, target } = input
  const contentHash = await input.fingerprint(content)
  const evidence = input.evidence ?? []
  const evidenceIds = new Set(evidence.map(hit => hit.chunkId))
  const review: WritingReview = {
    id: input.reviewId, target, contentHash, evidenceHash: input.evidenceHash, contentLength: content.length,
    evidence, usedEvidenceManifestHash: await input.fingerprint(writingReviewEvidenceManifest(evidence)),
    modelId, policyVersion: WRITING_REVIEW_POLICY, ranges: [], findings: [], failures: [], status: 'incomplete',
  }
  if (!content.trim()) return review
  const segments = writingReviewSegments(content)
  if (segments.length > MAX_SECTIONS) {
    review.failures.push({ start: 0, end: content.length, reason: 'budget' })
    return review
  }
  for (const segment of segments) {
    if (!input.isCurrent()) return review
    const boundary = { start: segment.start, end: segment.end }
    let raw: string
    try { raw = await input.inspect(segment) }
    catch { review.failures.push({ ...boundary, reason: 'request' }); continue }
    if (!input.isCurrent()) return review
    const findings = parseFindings(raw, segment, evidenceIds)
    if (!findings) {
      review.failures.push({ ...boundary, reason: 'response' })
      continue
    }
    review.ranges.push({ ...boundary, hash: await input.fingerprint(segment.text) })
    for (const finding of findings) {
      const id = await input.fingerprint(JSON.stringify([input.reviewId, finding.start, finding.end, finding.category, finding.description]))
      if (!review.findings.some(old => old.id === id)) review.findings.push({ id, ...finding })
    }
  }
  if (input.isCurrent() && !review.failures.length && reviewCoversFullDraft(review.ranges, content.length)) {
    review.status = review.findings.some(finding => finding.severity === 'blocking') ? 'needs-author' : 'ready'
  }
  return review
}

/** 用字段序列固定证据清单，避免序列化对象键顺序影响复验。 */
export function writingReviewEvidenceManifest(evidence: readonly WritingReviewEvidence[]): string {
  return JSON.stringify(evidence.map(hit => [
    hit.chunkId, hit.sourceId, hit.revisionId, hit.contentHash, hit.locator, hit.offsetStart, hit.offsetEnd, hit.text,
  ]))
}

function sameTarget(a: WritingDraftIdentity, b: WritingDraftIdentity): boolean {
  return a.projectId === b.projectId && a.branchId === b.branchId && a.chapterId === b.chapterId
    && a.draftId === b.draftId && a.revision === b.revision
}

/** 在存储准备提交时用重新读取的稿件、报告和授权判定同一版本。 */
export function verifyWritingFinalization(input: {
  target: WritingDraftIdentity; contentHash: string; evidenceHash: string; contentLength: number;
  report?: WritingReview; authorization?: WritingAuthorization;
}): boolean {
  const { report, authorization, target } = input
  if (!report || !authorization || authorization.revoked !== false || report.policyVersion !== WRITING_REVIEW_POLICY
    || report.id !== authorization.reportId || !sameTarget(target, report.target) || !sameTarget(target, authorization.target)
    || report.contentHash !== input.contentHash || authorization.contentHash !== input.contentHash
    || report.evidenceHash !== input.evidenceHash || authorization.evidenceHash !== input.evidenceHash
    || report.contentLength !== input.contentLength || report.failures.length
    || !reviewCoversFullDraft(report.ranges, input.contentLength)) return false
  if (report.status === 'incomplete' || (authorization.mode === 'automatic' && !authorization.rangeId)) return false
  return report.findings.every(f => f.severity === 'suggestion' || (authorization.mode === 'author'
    && f.disposition?.kind === 'intentional' && !!f.disposition.reason.trim()))
}
