import type { DatabaseSync } from 'node:sqlite'
import {
  LEARNING_EXPERIMENT_LIMITS, type LearningExperimentKind, type LearningExperimentUsage,
} from '../../src/shared/learning-experiments'

/** 超出 provider 的绝对截止时间后才释放其他实例的占用，预留费用和去重记录继续保留。 */
const LEASE_MS = 50_000
type ReservationRejection = 'busy' | 'duplicate' | 'call-limit' | 'daily-budget' | 'unpriced'

function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return [date.getFullYear(), month, day].join('-')
}

export class LearningExperimentBudget {
  constructor(private readonly database: DatabaseSync) {
    database.exec(`
      PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS learning_calls(
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('experience','strategy')),
        source_hash TEXT NOT NULL,
        local_date TEXT NOT NULL,
        lease_until INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('reserved','completed','unknown','not-sent')),
        usd_micros INTEGER CHECK(usd_micros >= 0),
        UNIQUE(kind,source_hash)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS learning_calls_date ON learning_calls(local_date);
      CREATE INDEX IF NOT EXISTS learning_calls_lease ON learning_calls(lease_until) WHERE status='reserved';
    `)
  }

  close(): void {
    this.database.close()
  }

  usage(at: Date): LearningExperimentUsage {
    const localDate = localDateKey(at)
    const row = this.database.prepare(`SELECT
      count(*) FILTER (WHERE kind='experience') AS experience,
      count(*) FILTER (WHERE kind='strategy') AS strategy,
      count(*) FILTER (WHERE usd_micros IS NULL) AS unpriced,
      coalesce(sum(usd_micros),0) AS usd_micros
      FROM learning_calls WHERE local_date=? AND status!='not-sent'`).get(localDate)
    return {
      localDate,
      experienceCalls: Number(row?.experience ?? 0),
      strategyCalls: Number(row?.strategy ?? 0),
      reservedOrSpentUsdMicros: Number(row?.usd_micros ?? 0),
      unpricedCalls: Number(row?.unpriced ?? 0),
      inFlight: Boolean(this.database.prepare(
        "SELECT 1 FROM learning_calls WHERE status='reserved' AND lease_until>? LIMIT 1",
      ).get(at.getTime())),
    }
  }

  reserve(
    kind: LearningExperimentKind, sourceHash: string, at: Date, dailyLimit: number | null, quote: number | null,
  ): number | ReservationRejection {
    // 原子取得预算和全设备的调用槽。两个窗口或实例都无法读到同一份剩余额度后重复扣款。
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const reservation = this.reserveWithLock(kind, sourceHash, at, dailyLimit, quote)
      this.database.exec('COMMIT')
      return reservation
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  private reserveWithLock(
    kind: LearningExperimentKind, sourceHash: string, at: Date, dailyLimit: number | null, quote: number | null,
  ): number | ReservationRejection {
    const current = this.usage(at)
    if (this.database.prepare('SELECT 1 FROM learning_calls WHERE kind=? AND source_hash=?').get(kind, sourceHash)) return 'duplicate'
    if (current.inFlight) return 'busy'
    const calls = kind === 'experience' ? current.experienceCalls : current.strategyCalls
    if (calls >= LEARNING_EXPERIMENT_LIMITS[kind].calls) return 'call-limit'
    if (dailyLimit === 0) return 'daily-budget'
    if (dailyLimit !== null) {
      if (quote === null || current.unpricedCalls > 0) return 'unpriced'
      if (quote > dailyLimit - current.reservedOrSpentUsdMicros) return 'daily-budget'
    }

    const reservation = this.database.prepare(`INSERT INTO learning_calls(kind,source_hash,local_date,lease_until,status,usd_micros)
      VALUES (?,?,?,?,'reserved',?)`).run(kind, sourceHash, current.localDate, at.getTime() + LEASE_MS, quote)
    return Number(reservation.lastInsertRowid)
  }

  finish(id: number, state: 'completed' | 'unknown' | 'not-sent', cost?: number): void {
    // 无用量回报、超时或中止继续占用预留值；回报用量较预期高时照实记账。
    this.database.prepare(`UPDATE learning_calls SET status=?,usd_micros=coalesce(?,usd_micros)
      WHERE id=? AND status='reserved'`).run(state, cost ?? null, id)
  }
}
