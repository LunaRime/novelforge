import { randomUUID } from 'node:crypto'
import { detectRunawayRepetition } from '../../src/services/text-quality-guard'
import {
  fileRevision, reviewCoversFullDraft, verifyWritingFinalization, writingReviewEvidenceManifest, WRITING_REVIEW_POLICY,
  type ChapterIndexDatabase, type FileChapterStore, type WritingAuthorization, type WritingReview, type WritingReviewEvidence,
} from '../../src/core'
import type {
  WritingFinalizationProof, WritingRangeAction, WritingReviewAction, WritingReviewSnapshot, WritingReviewState,
} from '../../src/shared/writing-review-ipc'
import { memorySourceRevision } from './memory-source-journal'

const TABLE = 'writing_review_dossiers'
const REVISION_HASH = /^[a-f0-9]{64}$/
const UUID = /^[a-f0-9-]{36}$/

/** 文件项目的保留库只保证基础 SQLite 接口。事务跟随当前文件提交锁。 */
export function writingReviewTransaction<T>(db: ChapterIndexDatabase, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function hasTable(db: ChapterIndexDatabase, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'").all(name).length === 1
}

function install(db: ChapterIndexDatabase): void {
  // 独立旁表保留旧版报告。开启后，所有新的正式稿提交都使用相同的准入契约。
  db.exec(`
    CREATE TABLE IF NOT EXISTS writing_review_dossiers (
      report_id TEXT PRIMARY KEY, draft_identity TEXT NOT NULL, report_json TEXT NOT NULL,
      authorization_id TEXT, authorization_json TEXT
    );
    CREATE INDEX IF NOT EXISTS writing_review_dossiers_draft ON writing_review_dossiers(draft_identity);
    CREATE TABLE IF NOT EXISTS writing_review_ranges (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, chapter_start INTEGER NOT NULL, chapter_end INTEGER NOT NULL,
      policy_version INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
    );
  `)
}

export function updateWritingRange(db: ChapterIndexDatabase, projectId: string, action: WritingRangeAction): string {
  if (!action || typeof action !== 'object') throw new Error('writing-range-invalid')
  if (action.kind === 'grant') {
    if (!Number.isSafeInteger(action.start) || !Number.isSafeInteger(action.end)
      || action.start < 1 || action.end < action.start || action.end - action.start >= 100) throw new Error('writing-range-invalid')
    install(db)
    const id = randomUUID()
    db.prepare('INSERT INTO writing_review_ranges(id,project_id,chapter_start,chapter_end,policy_version) VALUES (?,?,?,?,?)')
      .run(id, projectId, action.start, action.end, WRITING_REVIEW_POLICY)
    return id
  }
  if (action.kind !== 'revoke' || typeof action.id !== 'string' || !UUID.test(action.id)) throw new Error('writing-range-invalid')
  if (hasTable(db, 'writing_review_ranges')) db.prepare('UPDATE writing_review_ranges SET revoked=1 WHERE id=? AND project_id=?')
    .run(action.id, projectId)
  return action.id
}

function rangeAllows(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot, id: string | undefined): boolean {
  const chapterNumber = Number(snapshot.target.chapterId)
  return typeof id === 'string' && UUID.test(id) && snapshot.target.branchId === 'main' && Number.isSafeInteger(chapterNumber)
    && hasTable(db, 'writing_review_ranges')
    && db.prepare('SELECT 1 FROM writing_review_ranges WHERE id=? AND project_id=? AND chapter_start<=? AND chapter_end>=? AND revoked=0 AND policy_version=?')
      .all(id, snapshot.target.projectId, chapterNumber, chapterNumber, WRITING_REVIEW_POLICY).length === 1
}

function targetKey(snapshot: WritingReviewSnapshot): string {
  const { projectId, branchId, chapterId, draftId, revision } = snapshot.target
  return JSON.stringify([projectId, branchId, chapterId, draftId, revision])
}

type Dossier = { report: WritingReview; authorization?: WritingAuthorization }

function readDossier(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot, reportId?: string): Dossier | undefined {
  if (!hasTable(db, TABLE)) return undefined
  const rows = (reportId
    ? db.prepare('SELECT report_json, authorization_json FROM writing_review_dossiers WHERE draft_identity=? AND report_id=?')
      .all(targetKey(snapshot), reportId)
    : db.prepare('SELECT report_json, authorization_json FROM writing_review_dossiers WHERE draft_identity=? ORDER BY rowid DESC LIMIT 1')
      .all(targetKey(snapshot))) as Array<{ report_json: string; authorization_json: string | null }>
  const first = rows[0]
  if (!first) return undefined
  return { report: JSON.parse(first.report_json), authorization: first.authorization_json ? JSON.parse(first.authorization_json) : undefined }
}

function isValidReport(report: WritingReview, snapshot: WritingReviewSnapshot): boolean {
  if (!report || typeof report !== 'object' || typeof report.id !== 'string' || !UUID.test(report.id)
    || !report.target || typeof report.target !== 'object'
    || targetKey({ ...snapshot, target: report.target }) !== targetKey(snapshot)
    || report.evidenceHash !== snapshot.evidenceHash || report.policyVersion !== WRITING_REVIEW_POLICY
    || typeof report.modelId !== 'string' || report.modelId.length > 256
    || report.contentHash !== fileRevision(snapshot.content) || report.contentLength !== snapshot.content.length
    || !['incomplete','needs-author','ready'].includes(report.status)
    || !Array.isArray(report.evidence) || report.evidence.length > 20
    || !Array.isArray(report.failures) || report.failures.length > 32
    || !Array.isArray(report.ranges) || report.ranges.length > 32
    || !Array.isArray(report.findings) || report.findings.length > 2048) return false
  if (!report.evidence.every(hit => hit && typeof hit.chunkId === 'string' && hit.chunkId.length <= 256
    && typeof hit.sourceId === 'string' && hit.sourceId.length <= 512
    && typeof hit.revisionId === 'string' && hit.revisionId.length <= 512
    && typeof hit.contentHash === 'string' && REVISION_HASH.test(hit.contentHash)
    && typeof hit.locator === 'string' && hit.locator.length <= 1024
    && typeof hit.title === 'string' && hit.title.length <= 512
    && typeof hit.text === 'string' && hit.text.length <= 2000
    && Number.isSafeInteger(hit.offsetStart) && Number.isSafeInteger(hit.offsetEnd)
    && hit.offsetStart >= 0 && hit.offsetEnd >= hit.offsetStart)
    || report.usedEvidenceManifestHash !== fileRevision(writingReviewEvidenceManifest(report.evidence))) return false
  const evidenceIds = new Set(report.evidence.map(hit => hit.chunkId))
  if (evidenceIds.size !== report.evidence.length) return false
  if (!report.ranges.every(range => range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end)
    && range.start >= 0 && range.end <= snapshot.content.length && range.end > range.start
    && typeof range.hash === 'string' && REVISION_HASH.test(range.hash)
    && fileRevision(snapshot.content.slice(range.start, range.end)) === range.hash)) return false
  if (report.status !== 'incomplete' && (report.failures.length || !reviewCoversFullDraft(report.ranges, snapshot.content.length))) return false
  return report.findings.every(f => f && typeof f.id === 'string' && REVISION_HASH.test(f.id)
    && typeof f.quote === 'string' && f.quote.trim() && f.quote.length <= 500
    && typeof f.description === 'string' && f.description.length <= 1000
    && typeof f.category === 'string' && f.category.length <= 120
    && (f.severity === 'suggestion' || f.severity === 'blocking') && !f.disposition
    && Number.isSafeInteger(f.start) && Number.isSafeInteger(f.end) && f.start >= 0 && f.end > f.start
    && f.end <= snapshot.content.length && snapshot.content.slice(f.start, f.end) === f.quote
    && (f.evidenceId === undefined || evidenceIds.has(f.evidenceId)))
}

function view(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot): WritingReviewState {
  const enforced = hasTable(db, TABLE)
  const saved = readDossier(db, snapshot)
  const current = saved?.report.evidenceHash === snapshot.evidenceHash ? saved : undefined
  return { snapshot, enforced, report: current?.report,
    authorizationId: current?.authorization?.revoked === false && (current.authorization.mode === 'author'
      || rangeAllows(db, snapshot, current.authorization.rangeId)) ? current.authorization.id : undefined }
}

function writeReport(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot, report: WritingReview): void {
  if (!isValidReport(report, snapshot)) throw new Error('writing-review-invalid')
  install(db)
  db.prepare('INSERT INTO writing_review_dossiers(report_id,draft_identity,report_json) VALUES (?,?,?)')
    .run(report.id, targetKey(snapshot), JSON.stringify(report))
}

/** 调用方在事务内重新读取正文和依赖。每个裁决仅作用于当前报告和原文。 */
export function applyWritingReviewAction(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot, action: WritingReviewAction): WritingReviewState {
  if (!action || typeof action !== 'object') throw new Error('writing-review-action')
  if (action.kind === 'read') return view(db, snapshot)
  if (action.kind === 'report') {
    const next = action.report
    if (!isValidReport(next, snapshot)) throw new Error('writing-review-invalid')
    const previous = readDossier(db, snapshot)?.report
    if (previous?.evidenceHash === snapshot.evidenceHash) {
      // 保留同版仍未处置的问题，避免一次失败或漏报清空作者待办。
      const carried = previous.findings.filter(item => item.severity === 'blocking' && !item.disposition
        && !next.findings.some(f => f.severity === 'blocking' && f.start === item.start && f.end === item.end && f.category === item.category))
      for (const { evidenceId, ...item } of carried) {
        next.findings.push({ ...item, ...(next.evidence.some(hit => hit.chunkId === evidenceId) ? { evidenceId } : {}) })
      }
      if (next.status === 'ready' && next.findings.some(f => f.severity === 'blocking')) next.status = 'needs-author'
    }
    writeReport(db, snapshot, next)
    return view(db, snapshot)
  }
  if (action.kind === 'manual') {
    if (action.revision !== snapshot.target.revision || action.evidenceHash !== snapshot.evidenceHash || !snapshot.content.trim()) {
      throw new Error('writing-review-changed')
    }
    const existing = readDossier(db, snapshot)?.report
    if (existing?.evidenceHash === snapshot.evidenceHash
      && existing.findings.some(finding => finding.severity === 'blocking' && !finding.disposition)) {
      throw new Error('writing-review-blocked')
    }
    const contentHash = fileRevision(snapshot.content)
    const resolved = existing?.evidenceHash === snapshot.evidenceHash ? existing.findings.filter(finding => finding.disposition) : []
    // 人工签收复用当时看到的依据和裁决，保存时不会删除历史报告。
    const manualReport: WritingReview = { id: randomUUID(), target: snapshot.target, contentHash,
      contentLength: snapshot.content.length, evidenceHash: snapshot.evidenceHash, policyVersion: WRITING_REVIEW_POLICY,
      modelId: '', evidence: existing?.evidence ?? [],
      usedEvidenceManifestHash: existing?.usedEvidenceManifestHash ?? fileRevision(writingReviewEvidenceManifest([])),
      ranges: [{ start: 0, end: snapshot.content.length, hash: contentHash }], failures: [], findings: resolved, status: 'ready' }
    install(db)
    db.prepare('INSERT INTO writing_review_dossiers(report_id,draft_identity,report_json) VALUES (?,?,?)')
      .run(manualReport.id, targetKey(snapshot), JSON.stringify(manualReport))
    return view(db, snapshot)
  }

  const current = readDossier(db, snapshot)
  if (!current || current.report.evidenceHash !== snapshot.evidenceHash) throw new Error('writing-review-changed')
  const { report } = current
  if (action.kind === 'dispose') {
    if (action.reportId !== report.id || typeof action.reason !== 'string' || !action.reason.trim() || action.reason.length > 1000) {
      throw new Error('writing-review-disposition')
    }
    const finding = report.findings.find(item => item.id === action.findingId)
    if (!finding || finding.severity !== 'blocking') throw new Error('writing-review-finding')
    finding.disposition = { kind: 'intentional', reason: action.reason.trim() }
    if (report.status === 'needs-author' && report.findings.every(item => item.severity !== 'blocking' || item.disposition)) report.status = 'ready'
    // 更新作者处置后，旧授权须重新确认。
    db.prepare('UPDATE writing_review_dossiers SET report_json=?,authorization_id=NULL,authorization_json=NULL WHERE report_id=?')
      .run(JSON.stringify(report), report.id)
  } else if (action.kind === 'authorize') {
    if (action.reportId !== report.id || action.revision !== snapshot.target.revision) throw new Error('writing-review-changed')
    const automatic = action.rangeId !== undefined
    if (automatic && (!report.modelId || !rangeAllows(db, snapshot, action.rangeId))) throw new Error('writing-range-revoked')
    const authorization: WritingAuthorization = { id: randomUUID(), mode: automatic ? 'automatic' : 'author', revoked: false,
      rangeId: action.rangeId, target: snapshot.target, reportId: report.id, contentHash: report.contentHash, evidenceHash: report.evidenceHash }
    if (!verifyWritingFinalization({ ...snapshot, contentHash: fileRevision(snapshot.content), contentLength: snapshot.content.length, report, authorization })) {
      throw new Error('writing-review-blocked')
    }
    db.prepare('UPDATE writing_review_dossiers SET authorization_id=?,authorization_json=? WHERE report_id=?')
      .run(authorization.id, JSON.stringify(authorization), report.id)
  } else if (action.kind === 'revoke') {
    const authorization = current.authorization
    if (!authorization || action.authorizationId !== authorization.id) throw new Error('writing-review-authorization')
    db.prepare('UPDATE writing_review_dossiers SET authorization_json=? WHERE report_id=? AND authorization_id=?')
      .run(JSON.stringify({ ...authorization, revoked: true }), report.id, authorization.id)
  } else throw new Error('writing-review-action')
  return view(db, snapshot)
}

export function writingEvidenceForProof(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot, proof: WritingFinalizationProof) {
  return readDossier(db, snapshot, proof.reportId)?.report.evidence ?? []
}

/** 审稿引用的是定稿回执的版本，撤回后同文重定稿也必须引用新回执。 */
function prepareEvidenceReceipt(db: ChapterIndexDatabase) {
  if (!hasTable(db, 'memory_story_source_outbox')) return null
  const latest = db.prepare(`SELECT project_id, kind, revision_id, source_event_seq, content_hash FROM memory_story_source_outbox
    WHERE story_branch_id='main' AND source_id=? AND story_seq=? ORDER BY source_event_seq DESC LIMIT 1`)
  return (hit: WritingReviewEvidence, chapterNumber: number) => {
    const [head] = latest.all(hit.sourceId, chapterNumber) as {
      project_id: string; kind: string; revision_id: string; source_event_seq: number; content_hash: string
    }[]
    return head?.kind === 'accepted' && head.content_hash === hit.contentHash
      && memorySourceRevision(head.revision_id, head.source_event_seq) === hit.revisionId ? head : null
  }
}

/** 复核已经引用的文件来源，防止外部编辑超前于索引或记忆对账。 */
export async function fileWritingEvidenceIsCurrent(db: ChapterIndexDatabase, repo: FileChapterStore,
  evidence: readonly WritingReviewEvidence[], before: number) {
  if (!evidence.length) return true
  const receipt = prepareEvidenceReceipt(db)
  if (!receipt) return false
  const sources = new Map<number, Awaited<ReturnType<FileChapterStore['readCurrentChapterAt']>>>()
  for (const hit of evidence) {
    const number = /^chapter:([1-9]\d{0,9})$/.exec(hit.locator)?.[1]
    const storySeq = Number(number)
    if (!number || storySeq >= before) return false
    if (!sources.has(storySeq)) sources.set(storySeq, await repo.readCurrentChapterAt(storySeq))
    const current = sources.get(storySeq)
    const head = receipt(hit, storySeq)
    if (!current || !head || current.chapter.projectId !== head.project_id || current.chapter.status !== 'finalized'
      || current.chapter.id !== hit.sourceId || current.revision !== head.revision_id || fileRevision(current.chapter.content) !== hit.contentHash
      || current.chapter.content.slice(hit.offsetStart, hit.offsetEnd) !== hit.text) return false
  }
  return true
}

/** 引文再次核对主线正式稿及已登记的来源身份，避免信任仅由渲染端提供的定位。 */
export function sqliteWritingEvidenceIsCurrent(db: ChapterIndexDatabase, evidence: readonly WritingReviewEvidence[], before: number) {
  if (!evidence.length) return true
  const receipt = prepareEvidenceReceipt(db)
  if (!receipt || !hasTable(db, 'memory_story_chapter_identity')) return false
  const read = db.prepare(`SELECT c.body FROM drafts d JOIN contents c ON c.id=d.content_id
    JOIN memory_story_chapter_identity i ON i.chapter_number=d.chapter_number WHERE i.project_id=? AND i.source_id=? AND d.chapter_number=?
    AND d.branch_id IS NULL AND d.status='finalized' ORDER BY d.version DESC,d.id DESC LIMIT 1`)
  return evidence.every(hit => {
    const number = /^chapter:([1-9]\d{0,9})$/.exec(hit.locator)?.[1]
    const chapterNumber = Number(number)
    if (!number || chapterNumber >= before) return false
    const head = receipt(hit, chapterNumber)
    if (!head) return false
    const [current] = read.all(head.project_id, hit.sourceId, chapterNumber) as { body: string }[]
    return !!current && fileRevision(current.body) === hit.contentHash && current.body.slice(hit.offsetStart, hit.offsetEnd) === hit.text
  })
}

export function writingReviewEnforced(db: ChapterIndexDatabase): boolean {
  return hasTable(db, TABLE)
}

export function writingFinalizationAllowed(db: ChapterIndexDatabase, snapshot: WritingReviewSnapshot, proof?: WritingFinalizationProof) {
  // 尚未启用新版审查的旧项目可继续读取或手动迁移。任何声称携带凭据的路径均核对凭据。
  if (proof === undefined) return !hasTable(db, TABLE)
  if (!proof || typeof proof.reportId !== 'string' || typeof proof.authorizationId !== 'string') return false
  if (detectRunawayRepetition(snapshot.content).runaway) return false
  const latest = readDossier(db, snapshot)
  if (!latest || latest.report.id !== proof.reportId || latest.authorization?.id !== proof.authorizationId) return false
  if (latest.authorization.mode === 'automatic' && !rangeAllows(db, snapshot, latest.authorization.rangeId)) return false
  return verifyWritingFinalization({ ...snapshot, contentHash: fileRevision(snapshot.content), contentLength: snapshot.content.length,
    report: latest.report, authorization: latest.authorization })
}

/** 复验作品设定、蓝图、角色和本章之前正式稿的稳定投影。 */
export function writingEvidenceHash(db: ChapterIndexDatabase, chapterNumber: number, fileProject = false): string {
  const archives = hasTable(db, 'project_archives') ? db.prepare('SELECT * FROM project_archives ORDER BY rowid').all() : []
  const core = hasTable(db, 'project_core') ? db.prepare('SELECT * FROM project_core ORDER BY rowid').all() : []
  const characters = hasTable(db, 'characters') ? db.prepare('SELECT * FROM characters ORDER BY rowid').all() : []
  const blueprint = hasTable(db, 'blueprints') ? db.prepare('SELECT * FROM blueprints WHERE chapter_number=?').all(chapterNumber) : []
  const accepted = !fileProject && hasTable(db, 'drafts') ? db.prepare("SELECT id, content_hash FROM drafts WHERE chapter_number<? AND status='finalized' ORDER BY id").all(chapterNumber) : []
  const files = hasTable(db, 'file_draft_states') ? db.prepare("SELECT chapter_id, revision FROM file_draft_states WHERE status='finalized' ORDER BY chapter_id").all() : []
  const journal = hasTable(db, 'memory_story_source_outbox') ? db.prepare(`SELECT project_id, story_branch_id, source_id,
    max(source_event_seq) AS head FROM memory_story_source_outbox WHERE story_seq < ?
    GROUP BY project_id, story_branch_id, source_id ORDER BY project_id, story_branch_id, source_id`).all(chapterNumber) : []
  return fileRevision(JSON.stringify([archives, core, characters, blueprint, accepted, files, journal]))
}
