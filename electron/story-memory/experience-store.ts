import type { DatabaseSync } from 'node:sqlite'
import type { ExperienceEntry, ExperienceEvidence, ExperienceLearningView, ExperienceScope } from '../../src/shared/experience-learning'
import { EXPERIENCE_MERGE_MS, experienceDigest, type ExperienceProjection, type ExperienceSignal } from '../agent-context/experience-observer'

const RETENTION_MS = 30 * 86_400_000
const RECENT_LIMIT = 100
const EVIDENCE_LIMIT = 50
type Decision = 'activate' | 'revoke'

export const EXPERIENCE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS experience_snapshots (
    source_id TEXT PRIMARY KEY, digest TEXT NOT NULL, completed INTEGER NOT NULL, failed INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS experience_entries (
    candidate_id TEXT PRIMARY KEY, touched_at_ms INTEGER NOT NULL, last_signal TEXT NOT NULL,
    decision TEXT CHECK(decision IN ('activate','revoke')), confirmed_action TEXT, decided_at_ms INTEGER,
    suggestion TEXT, suggestion_digest TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS experience_entries_recent ON experience_entries(touched_at_ms DESC,candidate_id);
  CREATE TABLE IF NOT EXISTS experience_signals (
    source_id TEXT NOT NULL REFERENCES experience_snapshots(source_id) ON DELETE CASCADE, signal_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL REFERENCES experience_entries(candidate_id), signal_json TEXT NOT NULL, at_ms INTEGER NOT NULL,
    PRIMARY KEY(source_id,signal_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS experience_signals_entry ON experience_signals(candidate_id,at_ms,source_id,signal_id);
`

type EntryRow = { candidate_id: string; last_signal: string; decision: Decision | null; confirmed_action: string | null;
  suggestion: string | null; suggestion_digest: string | null }
type SignalRow = ExperienceSignal & { sourceId: string }

function transaction<T>(db: DatabaseSync, apply: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = apply()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* SQLite 可能已回滚。 */ }
    throw error
  }
}

function evidence({ sourceId, taskId, messageId, atMs }: SignalRow): ExperienceEvidence {
  return { sourceId, taskId, messageId, atMs }
}

/** 作者确认和自动状态分离；每次读取都使用当时仍可定位的正反证据。 */
export class ExperienceStore {
  constructor(private readonly db: DatabaseSync, readonly scope: ExperienceScope) {}

  hasSource(sourceId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM experience_snapshots WHERE source_id=?').get(sourceId)
  }

  sources(): string[] {
    return this.db.prepare('SELECT source_id FROM experience_snapshots ORDER BY source_id')
      .all().map(row => String(row.source_id))
  }

  /** 快照来源是幂等交付键。更换正文、撤销反馈和删除不会留下仍生效的旧证据。 */
  apply(projection: ExperienceProjection, atMs: number): boolean {
    if (projection.scope !== this.scope) return false
    const { sourceId, signals, completed, failed, completeSnapshot } = projection
    const digest = experienceDigest(projection)
    return transaction(this.db, () => {
      const previous = this.db.prepare('SELECT digest,completed,failed FROM experience_snapshots WHERE source_id=?').get(sourceId)
      if (previous?.digest === digest) return false
      this.db.prepare(`INSERT INTO experience_snapshots VALUES (?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET
        digest=excluded.digest,completed=excluded.completed,failed=excluded.failed`).run(sourceId, digest,
        completeSnapshot ? completed : Math.max(completed, Number(previous?.completed ?? 0)),
        completeSnapshot ? failed : Math.max(failed, Number(previous?.failed ?? 0)))
      const existing = this.db.prepare('SELECT signal_id,candidate_id,signal_json FROM experience_signals WHERE source_id=?').all(sourceId)
      const existingById = new Map(existing.map(row => [String(row.signal_id), row]))
      const affected = new Set<string>()
      const entry = this.db.prepare(`INSERT INTO experience_entries(candidate_id,touched_at_ms,last_signal) VALUES (?,?,?)
        ON CONFLICT(candidate_id) DO UPDATE SET touched_at_ms=excluded.touched_at_ms,last_signal=excluded.last_signal`)
      const signal = this.db.prepare(`INSERT INTO experience_signals VALUES (?,?,?,?,?) ON CONFLICT(source_id,signal_id)
        DO UPDATE SET candidate_id=excluded.candidate_id,signal_json=excluded.signal_json,at_ms=excluded.at_ms`)
      for (const current of signals) {
        const prior = existingById.get(current.id)
        existingById.delete(current.id)
        const value = JSON.stringify(current)
        if (prior?.signal_json === value) continue
        entry.run(current.candidateId, atMs, JSON.stringify({ ...current, action: '' }))
        signal.run(sourceId, current.id, current.candidateId, value, current.atMs)
        if (prior) affected.add(String(prior.candidate_id))
      }
      if (completeSnapshot) {
        const remove = this.db.prepare('DELETE FROM experience_signals WHERE source_id=? AND signal_id=?')
        for (const [id, prior] of existingById) {
          remove.run(sourceId, id)
          affected.add(String(prior.candidate_id))
        }
      }
      this.clearOldSuggestions(affected, atMs)
      return true
    })
  }

  withdraw(sourceId: string, atMs: number): void {
    transaction(this.db, () => {
      const ids = this.db.prepare('SELECT DISTINCT candidate_id FROM experience_signals WHERE source_id=?').all(sourceId)
      this.db.prepare('DELETE FROM experience_snapshots WHERE source_id=?').run(sourceId)
      this.clearOldSuggestions(ids.map(row => String(row.candidate_id)), atMs)
    })
  }

  private readSignals(id: string): SignalRow[] {
    return this.db.prepare('SELECT source_id,signal_json FROM experience_signals WHERE candidate_id=? ORDER BY at_ms,source_id,signal_id')
      .all(id).map(row => ({ ...JSON.parse(String(row.signal_json)) as ExperienceSignal, sourceId: String(row.source_id) }))
  }

  private clearOldSuggestions(ids: Iterable<string>, atMs: number): void {
    const clear = this.db.prepare('UPDATE experience_entries SET touched_at_ms=?,suggestion=NULL,suggestion_digest=NULL WHERE candidate_id=?')
    for (const id of ids) clear.run(atMs, id)
  }

  private entry(id: string): EntryRow | undefined {
    return this.db.prepare('SELECT * FROM experience_entries WHERE candidate_id=?').get(id) as EntryRow | undefined
  }

  private view(row: EntryRow, now: number, automaticActivation: boolean): ExperienceEntry {
    const signals = this.readSignals(row.candidate_id)
    const supporting = signals.filter(signal => !signal.negative)
    const opposing = signals.filter(signal => signal.negative)
    const reference = supporting.at(-1) ?? opposing.at(-1) ?? JSON.parse(row.last_signal) as ExperienceSignal
    const independent = new Set(supporting.map(signal => signal.taskId)).size
    const explicit = supporting.some(signal => signal.explicit)
    const opposingPreference = reference.kind === 'preference' && supporting.length > 0 && opposing.length > 0
    const authorConfirmed = row.decision === 'activate'
    const age = signals.at(-1)?.atMs
    const expiry = age === undefined || explicit || authorConfirmed ? undefined : age + RETENTION_MS
    let status: ExperienceEntry['status'] = 'candidate'
    if (row.decision === 'revoke') status = 'revoked'
    else if (opposingPreference) status = 'disputed'
    else if (authorConfirmed) status = 'active'
    else if (!signals.length) status = 'stale'
    else if (expiry !== undefined && now >= expiry) status = 'archived'
    else if (this.scope === 'project' && (explicit || (automaticActivation && independent >= 3 && reference.lowRisk))) status = 'active'
    const target = this.target(row, signals, now)
    const sourceDigest = target?.evidence
    return { id: row.candidate_id, kind: reference.kind, scope: this.scope, situation: reference.situation,
      action: row.confirmed_action ?? (signals.length ? reference.action : ''), outcome: reference.outcome, status,
      confidenceClass: authorConfirmed ? 'confirmed' : explicit ? 'explicit' : independent >= 3 ? 'repeated' : 'observed',
      evidenceRefs: supporting.slice(-EVIDENCE_LIMIT).map(evidence), counterEvidenceRefs: opposing.slice(-EVIDENCE_LIMIT).map(evidence),
      applicableTaskKinds: reference.kind === 'preference' ? ['writing', 'revision'] : [reference.situation], expiresAt: expiry,
      canExtract: status === 'candidate' && target !== null && row.suggestion_digest !== sourceDigest,
      suggestion: sourceDigest && row.suggestion_digest === sourceDigest ? row.suggestion ?? undefined : undefined }
  }

  list(now: number, automaticActivation: boolean): ExperienceLearningView {
    const rows = this.db.prepare('SELECT * FROM experience_entries ORDER BY touched_at_ms DESC,candidate_id LIMIT ?')
      .all(RECENT_LIMIT) as EntryRow[]
    const totals = this.db.prepare('SELECT sum(completed) AS completed,sum(failed) AS failed FROM experience_snapshots').get()
    return { completedTurns: Number(totals?.completed ?? 0), failedTurns: Number(totals?.failed ?? 0), pending: 0,
      entries: rows.map(row => this.view(row, now, automaticActivation)) }
  }

  decide(id: string, decision: Decision, atMs: number): boolean {
    return transaction(this.db, () => {
      const row = this.entry(id)
      if (!row) return false
      const entry = this.view(row, atMs, false)
      if (decision === 'activate' && (entry.kind !== 'preference' || !entry.evidenceRefs.length
        || entry.status === 'disputed' || entry.status === 'revoked')) return false
      // 作者确认形成独立审计记录。之后删除消息，只撤回消息贡献。
      return this.db.prepare(`UPDATE experience_entries SET decision=?,confirmed_action=?,decided_at_ms=?,touched_at_ms=?
        WHERE candidate_id=?`).run(decision, decision === 'activate' ? entry.action : null, atMs, atMs, id).changes === 1
    })
  }

  /** 仅固定写作习惯可提供给付费模型，避免把任意聊天、正文或密码带出范围。 */
  private target(row: EntryRow, signals: SignalRow[], now: number) {
    if (row.decision || !signals.length || signals.some(signal => signal.negative || signal.explicit || !signal.lowRisk)) return null
    const latest = signals.at(-1)!
    if (latest.kind !== 'preference' || now < latest.atMs + EXPERIENCE_MERGE_MS || now >= latest.atMs + RETENTION_MS) return null
    return { candidateId: row.candidate_id, sourceKey: latest.taskId, text: latest.action,
      evidence: experienceDigest(signals.map(signal => [signal.id, signal.taskId, signal.action])) }
  }

  extractionTarget(id: string, now: number) {
    const row = this.entry(id)
    if (!row) return null
    const target = this.target(row, this.readSignals(id), now)
    return target && target.evidence !== row.suggestion_digest ? target : null
  }

  storeSuggestion(id: string, frozenEvidence: string, text: string, now: number): boolean {
    return transaction(this.db, () => {
      const target = this.extractionTarget(id, now)
      if (!target || target.evidence !== frozenEvidence || !text.trim() || text.length > 640) return false
      return this.db.prepare('UPDATE experience_entries SET suggestion=?,suggestion_digest=? WHERE candidate_id=?')
        .run(text.trim(), frozenEvidence, id).changes === 1
    })
  }
}
