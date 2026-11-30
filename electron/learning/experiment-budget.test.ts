import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LearningExperimentBudget } from './experiment-budget'

const date = new Date(2026, 10, 30, 23, 59)
const quote = 10
let directory: string
let first: LearningExperimentBudget
let second: LearningExperimentBudget

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'novelforge-learning-'))
  const location = join(directory, 'learning.sqlite')
  first = new LearningExperimentBudget(new DatabaseSync(location))
  second = new LearningExperimentBudget(new DatabaseSync(location))
})
afterEach(() => {
  first.close()
  second.close()
  rmSync(directory, { recursive: true, force: true })
})

describe('学习费用账本', () => {
  it('跨连接占用单飞、跨重启去重，失败仍计数，金额由两条链共用', () => {
    const id = first.reserve('strategy', 'strategy-1', date, 15, quote)
    expect(id).toEqual(expect.any(Number))
    expect(second.reserve('experience', 'experience-1', date, 15, quote)).toBe('busy')
    first.finish(id as number, 'unknown')
    expect(second.reserve('strategy', 'strategy-1', date, 15, quote)).toBe('duplicate')
    expect(second.reserve('experience', 'experience-1', date, 15, quote)).toBe('daily-budget')
    expect(second.usage(date)).toEqual({
      localDate: '2026-11-30', experienceCalls: 0, strategyCalls: 1, reservedOrSpentUsdMicros: 10,
      unpricedCalls: 0, inFlight: false,
    })
  })

  it('采纳真实用量、限制未定价请求，跨午夜结算仍回写预约日', () => {
    const id = first.reserve('experience', 'experience-1', date, 15, quote) as number
    second.finish(id, 'completed', 4)
    const nextDate = new Date(2026, 11, 1, 0, 1)
    expect(first.reserve('experience', 'experience-2', nextDate, 15, null)).toBe('unpriced')
    expect(first.reserve('experience', 'experience-2', nextDate, 0, null)).toBe('daily-budget')
    const secondId = second.reserve('experience', 'experience-2', nextDate, null, null) as number
    second.finish(secondId, 'completed')
    expect(first.reserve('strategy', 'strategy-2', nextDate, 15, quote)).toBe('unpriced')
    expect(first.usage(date).reservedOrSpentUsdMicros).toBe(4)
    expect(first.usage(nextDate)).toMatchObject({ localDate: '2026-12-01', experienceCalls: 1, unpricedCalls: 1 })
  })

  it('同日计入崩溃的请求，租约过期后释放单飞并遵守各自调用上限', () => {
    expect(first.reserve('strategy', 'strategy-1', date, null, quote)).toEqual(expect.any(Number))
    const later = new Date(date.valueOf() + 21_000)
    expect(second.reserve('strategy', 'strategy-2', later, null, quote)).toBe('busy')
    const expired = new Date(date.valueOf() + 55_000)
    const id = second.reserve('strategy', 'strategy-2', expired, null, quote) as number
    expect(id).toEqual(expect.any(Number))
    second.finish(id, 'completed', 20)
    expect(first.reserve('strategy', 'strategy-3', expired, null, quote)).toBe('call-limit')
    expect(first.usage(date).reservedOrSpentUsdMicros).toBe(30)
    for (let n = 0; n < 10; n += 1) {
      const experienceId = first.reserve('experience', String(n), expired, null, quote) as number
      expect(experienceId).toEqual(expect.any(Number))
      first.finish(experienceId, 'completed', 1)
    }
    expect(first.reserve('experience', '11', expired, null, quote)).toBe('call-limit')
  })
})
