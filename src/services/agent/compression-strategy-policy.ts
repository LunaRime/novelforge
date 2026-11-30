import { z } from 'zod'
import type { CompressionOutputReport, CompressionPairComparison, CompressionStrategyId } from './compression-strategy'

const HOLDOUT_MIN_SAMPLES = 30
const HOLDOUT_MIN_GROUPS = 5
const CANARY_PERCENT = 10
const OBSERVATIONS_FOR_STABILITY = 30
const TASKS_FOR_STABILITY = 5
const ROLLBACK_WINDOW = 20
const SAMPLE_ID = z.string().min(1).max(256)
const COUNT = z.number().int().min(0)
const FRACTION = z.number().min(0).max(1)
const REASONS = z.enum([
  'insufficient-holdout', 'hard-gate', 'quality-regression', 'insufficient-gain', 'unmeasured',
  'recovery-regression', 'qualified', 'stable-observations',
])

export type CompressionTrialReason = z.infer<typeof REASONS>

export interface CompressionHoldoutPair {
  sampleId: string
  groupId: string
  comparison: CompressionPairComparison
}

const SUMMARY = z.object({
  inputTokens: COUNT,
  outputTokens: COUNT,
  downstreamInputTokens: COUNT,
  p95LatencyMs: z.number().min(0),
  costMicros: COUNT.nullable(),
  questionAccuracy: FRACTION.nullable(),
  taskCompletionRate: FRACTION.nullable(),
  recoveryRate: FRACTION.nullable(),
  hardPassRate: FRACTION.nullable(),
})

const METRICS = z.object({
  samples: COUNT,
  groups: COUNT,
  sourceConversations: COUNT,
  baseline: SUMMARY,
  candidate: SUMMARY,
  /** 以来源组为独立观察单位，避免把同组重复问答当成独立样本。 */
  questionAccuracyDelta95: z.tuple([z.number().min(-1).max(1), z.number().min(-1).max(1)]).nullable(),
})

type Metrics = z.infer<typeof METRICS>

export interface CompressionHoldoutReport {
  reason: CompressionTrialReason
  metrics: Metrics
}

function p95(values: number[]) {
  const ordered = [...values].sort((left, right) => left - right)
  return ordered[Math.ceil(ordered.length * 0.95) - 1] ?? 0
}

function rate(values: (boolean | null)[]): number | null {
  return values.length && values.every(value => value !== null) ? values.filter(Boolean).length / values.length : null
}

function summarize(reports: readonly CompressionOutputReport[]): z.infer<typeof SUMMARY> {
  const sum = (field: 'inputTokens' | 'outputTokens' | 'downstreamInputTokens' | 'costMicros') =>
    reports.reduce((total, report) => total + Math.max(0, report[field] ?? 0), 0)
  const questions = reports.reduce((total, report) => total + report.questions, 0)
  return {
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    downstreamInputTokens: sum('downstreamInputTokens'),
    p95LatencyMs: Math.max(0, p95(reports.map(report => report.latencyMs))),
    costMicros: reports.length && reports.every(report => report.costMicros !== null) ? sum('costMicros') : null,
    questionAccuracy: questions ? reports.reduce((total, report) => total + report.correctAnswers, 0) / questions : null,
    taskCompletionRate: rate(reports.map(report => report.taskCompleted)),
    recoveryRate: rate(reports.map(report => report.recoveryOk)),
    hardPassRate: rate(reports.map(report => report.issues.length === 0)),
  }
}

function groupQuestionDelta95(groups: Iterable<CompressionPairComparison[]>): Metrics['questionAccuracyDelta95'] {
  const deltas: number[] = []
  for (const pairs of groups) {
    const questions = pairs.reduce((sum, pair) => sum + pair.baseline.questions, 0)
    if (questions > 0) {
      const difference = pairs.reduce((sum, pair) => sum + pair.candidate.correctAnswers - pair.baseline.correctAnswers, 0)
      deltas.push(difference / questions)
    }
  }
  if (deltas.length < 2) return null
  const mean = deltas.reduce((sum, value) => sum + value, 0) / deltas.length
  const variance = deltas.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (deltas.length - 1)
  // 小样本采用 t(4) 临界值的保守近似，评估门槛仍以实际留出结果为准。
  const margin = 2.776 * Math.sqrt(variance / deltas.length)
  return [Math.max(-1, mean - margin), Math.min(1, mean + margin)]
}

function deduplicate(pairs: readonly CompressionHoldoutPair[]) {
  const seen = new Set<string>()
  const hashes = new Set<string>()
  return pairs.filter(({ sampleId, groupId, comparison }) => {
    if (!sampleId || !groupId || seen.has(sampleId) || hashes.has(comparison.sourceManifestHash)) return false
    seen.add(sampleId)
    hashes.add(comparison.sourceManifestHash)
    return true
  })
}

/** 相同来源只能留一份；任何一个配对失去硬约束都拒绝晋级。回放可比较效果，但不能授权真实试用。 */
export function evaluateCompressionHoldout(pairs: readonly CompressionHoldoutPair[]): CompressionHoldoutReport {
  const unique = deduplicate(pairs)
  const byGroup = new Map<string, CompressionPairComparison[]>()
  for (const { groupId, comparison } of unique) {
    const group = byGroup.get(groupId) ?? []
    group.push(comparison)
    byGroup.set(groupId, group)
  }
  const metrics: Metrics = {
    samples: unique.length,
    groups: byGroup.size,
    sourceConversations: new Set(unique.map(({ comparison }) => comparison.sourceConversationId)).size,
    baseline: summarize(unique.map(({ comparison }) => comparison.baseline)),
    candidate: summarize(unique.map(({ comparison }) => comparison.candidate)),
    questionAccuracyDelta95: groupQuestionDelta95(byGroup.values()),
  }
  const { baseline, candidate } = metrics
  const reason = (() => {
    if (unique.length < HOLDOUT_MIN_SAMPLES || byGroup.size < HOLDOUT_MIN_GROUPS
      || metrics.sourceConversations < HOLDOUT_MIN_GROUPS) return 'insufficient-holdout'
    if (unique.some(({ comparison }) => !comparison.comparable
      || comparison.baseline.issues.length || comparison.candidate.issues.length)) return 'hard-gate'
    if (unique.some(({ comparison }) => [comparison.baseline, comparison.candidate].some(report =>
      report.basis !== 'measured' || report.latencyMs < 0 || report.costMicros === null
      || report.questions === 0 || report.taskCompleted === null || report.recoveryOk === null))) return 'unmeasured'
    if (baseline.questionAccuracy === null || candidate.questionAccuracy === null
      || baseline.taskCompletionRate === null || candidate.taskCompletionRate === null
      || baseline.recoveryRate === null || candidate.recoveryRate === null
      || baseline.costMicros === null || candidate.costMicros === null) return 'unmeasured'
    if (baseline.questionAccuracy - candidate.questionAccuracy > 0.0100000001
      || candidate.taskCompletionRate < baseline.taskCompletionRate || candidate.recoveryRate < baseline.recoveryRate
      || candidate.costMicros > baseline.costMicros) return 'quality-regression'
    const tokenGain = baseline.downstreamInputTokens > 0 && candidate.downstreamInputTokens <= baseline.downstreamInputTokens * 0.9
    const latencyGain = baseline.p95LatencyMs > 0 && candidate.p95LatencyMs <= baseline.p95LatencyMs * 0.9
    return tokenGain || latencyGain ? 'qualified' : 'insufficient-gain'
  })()
  return { reason, metrics }
}

const OUTPUT_REPORT = z.object({
  issues: z.array(z.enum([
    'constraint', 'negation', 'number', 'todo', 'receipt', 'identity', 'authorization', 'decision',
    'source', 'budget', 'tools', 'recovery', 'evidence-unavailable',
  ])).max(13),
  questions: COUNT,
  correctAnswers: COUNT,
  taskCompleted: z.boolean().nullable(),
  recoveryOk: z.boolean().nullable(),
  inputTokens: COUNT,
  outputTokens: COUNT,
  downstreamInputTokens: COUNT,
  latencyMs: z.number().min(-1),
  costMicros: COUNT.nullable(),
  basis: z.enum(['measured', 'replay']),
})

const PAIR = z.object({
  sampleId: SAMPLE_ID,
  groupId: SAMPLE_ID,
  comparison: z.object({
    baseline: OUTPUT_REPORT,
    candidate: OUTPUT_REPORT,
    comparable: z.boolean(),
    sourceManifestHash: z.string().regex(/^[a-f0-9]{64}$/u),
    sourceConversationId: SAMPLE_ID,
  }),
})

const MAX_PENDING_PAIRS = 64
const MAX_PENDING_POOLS = 12
const OBSERVATION = z.object({
  id: SAMPLE_ID,
  taskId: SAMPLE_ID,
  hardPass: z.boolean(),
  baselineRecovered: z.boolean(),
  candidateRecovered: z.boolean(),
})
export type CompressionTrialObservation = z.infer<typeof OBSERVATION>

const TRIAL = z.object({
  trialId: SAMPLE_ID,
  candidateVersion: z.literal('candidate-v1'),
  phase: z.enum(['baseline', 'canary', 'stable']),
  reason: REASONS,
  metrics: METRICS,
  observations: z.array(OBSERVATION).max(128),
})
type Trial = z.infer<typeof TRIAL>
const PAST_TRIAL = TRIAL.omit({ observations: true }).extend({ poolKey: z.string().min(1).max(2048) })

export interface CompressionStrategyStore {
  version: 1
  pools: Record<string, Trial>
  history: z.infer<typeof PAST_TRIAL>[]
  pending: Record<string, CompressionHoldoutPair[]>
}

const POOL_KEY = z.tuple([
  SAMPLE_ID, SAMPLE_ID, SAMPLE_ID, SAMPLE_ID.nullable(), z.number().int().positive(),
  SAMPLE_ID, z.number().int().positive(), SAMPLE_ID, SAMPLE_ID.nullable(),
])

function isPoolKey(key: string) {
  if (key.length > 2048) return false
  try { return POOL_KEY.safeParse(JSON.parse(key)).success } catch { return false }
}

export function emptyCompressionStrategyStore(): CompressionStrategyStore {
  return { version: 1, pools: {}, history: [], pending: {} }
}

/** 旧规则统计和损坏的策略记录都不能在加载时产生准入。 */
export function resolveCompressionStrategyStore(raw: unknown): CompressionStrategyStore {
  const state = z.object({
    version: z.literal(1), pools: z.record(z.string(), z.unknown()), history: z.array(z.unknown()),
    pending: z.record(z.string(), z.unknown()).optional(),
  }).safeParse(raw)
  if (!state.success) return emptyCompressionStrategyStore()
  const pools: Record<string, Trial> = {}
  for (const [key, entry] of Object.entries(state.data.pools)) {
    if (!isPoolKey(key)) continue
    const parsed = TRIAL.safeParse(entry)
    if (!parsed.success) continue
    const trial = parsed.data
    if (trial.phase !== 'baseline' && (
      trial.metrics.samples < HOLDOUT_MIN_SAMPLES || trial.metrics.groups < HOLDOUT_MIN_GROUPS
      || trial.metrics.sourceConversations < HOLDOUT_MIN_GROUPS
      || trial.metrics.candidate.hardPassRate !== 1 || trial.metrics.baseline.hardPassRate !== 1
      || trial.metrics.baseline.costMicros === null || trial.metrics.candidate.costMicros === null
      || trial.metrics.baseline.recoveryRate !== 1 || trial.metrics.candidate.recoveryRate !== 1
      || (trial.phase === 'canary' ? trial.reason !== 'qualified'
        : trial.reason !== 'stable-observations' || !hasStableObservationCoverage(trial.observations))
    )) continue
    pools[key] = trial
  }
  const history = state.data.history.slice(-32).flatMap(entry => {
    const parsed = PAST_TRIAL.safeParse(entry)
    return parsed.success && isPoolKey(parsed.data.poolKey) ? [parsed.data] : []
  })
  const pending: CompressionStrategyStore['pending'] = {}
  for (const [key, entry] of Object.entries(state.data.pending ?? {}).slice(-MAX_PENDING_POOLS)) {
    const parsed = z.array(PAIR).max(MAX_PENDING_PAIRS).safeParse(entry)
    if (parsed.success && isPoolKey(key) && pools[key]?.phase !== 'canary' && pools[key]?.phase !== 'stable') {
      pending[key] = deduplicate(parsed.data)
    }
  }
  return { version: 1, pools, history, pending }
}

export function offerCompressionTrial(
  store: CompressionStrategyStore, poolKey: string, trialId: string, pairs: readonly CompressionHoldoutPair[],
): CompressionStrategyStore {
  if (!isPoolKey(poolKey) || !SAMPLE_ID.safeParse(trialId).success) return store
  const previous = store.pools[poolKey]
  // 活动试用及稳定版本只能由观察或关闭退出。重放同一批评测不会重置统计。
  if (previous && (previous.phase !== 'baseline' || previous.trialId === trialId)) return store
  const { reason, metrics } = evaluateCompressionHoldout(pairs)
  const phase = reason === 'qualified' ? 'canary' : 'baseline'
  const history = previous ? [...store.history, {
    poolKey, trialId: previous.trialId, candidateVersion: previous.candidateVersion, metrics: previous.metrics,
    phase: previous.phase, reason: previous.reason,
  }].slice(-32) : store.history
  return { ...store, history, pools: {
    ...store.pools, [poolKey]: { trialId, candidateVersion: 'candidate-v1', phase, reason, metrics, observations: [] },
  } }
}

/** 只保存固定策略的留出对照分数与来源指纹，聊天原文和摘要不进入全局试验统计。 */
export function recordCompressionHoldoutPair(
  store: CompressionStrategyStore, poolKey: string, pair: CompressionHoldoutPair,
): CompressionStrategyStore {
  const trial = store.pools[poolKey]
  if (!isPoolKey(poolKey) || (trial && (trial.phase !== 'baseline' || trial.observations.length > 0))
    || !PAIR.safeParse(pair).success || pair.comparison.baseline.basis !== 'measured' || pair.comparison.candidate.basis !== 'measured') return store
  const existing = store.pending[poolKey] ?? []
  const unique = deduplicate([...existing, pair])
  if (unique.length === existing.length || pair.comparison.sourceManifestHash === trial?.trialId) return store
  const pairs = unique.slice(-MAX_PENDING_PAIRS)
  const pending = { ...store.pending }
  delete pending[poolKey]
  const ready = pairs.length >= HOLDOUT_MIN_SAMPLES
    && new Set(pairs.map(sample => sample.groupId)).size >= HOLDOUT_MIN_GROUPS
    && new Set(pairs.map(sample => sample.comparison.sourceConversationId)).size >= HOLDOUT_MIN_GROUPS
  if (ready) return offerCompressionTrial({ ...store, pending }, poolKey, pair.comparison.sourceManifestHash, pairs)
  pending[poolKey] = pairs
  return { ...store, pending: Object.fromEntries(Object.entries(pending).slice(-MAX_PENDING_POOLS)) }
}
function taskBucket(id: string) {
  let hash = 2166136261
  for (const character of id) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619)
  return (hash >>> 0) % 100
}

export function chooseCompressionStrategy(
  store: CompressionStrategyStore, poolKey: string, taskId: string, enabled: boolean,
): { strategy: CompressionStrategyId; trialId?: string } {
  const trial = enabled && taskId ? store.pools[poolKey] : undefined
  if (!trial || trial.phase === 'baseline' || (trial.phase === 'canary' && taskBucket(taskId) >= CANARY_PERCENT)) {
    return { strategy: 'baseline-v1' }
  }
  return { strategy: trial.candidateVersion, trialId: trial.trialId }
}

function hasStableObservationCoverage(observations: readonly CompressionTrialObservation[]): boolean {
  return observations.length >= OBSERVATIONS_FOR_STABILITY
    && new Set(observations.map(observation => observation.taskId)).size >= TASKS_FOR_STABILITY
    && observations.every(observation => observation.hardPass)
}

export function observeCompressionTrial(
  store: CompressionStrategyStore, poolKey: string, trialId: string, observation: CompressionTrialObservation,
): CompressionStrategyStore {
  const trial = store.pools[poolKey]
  if (!trial || trial.phase === 'baseline' || trial.trialId !== trialId || !OBSERVATION.safeParse(observation).success) return store
  const found = trial.observations.findIndex(existing => existing.id === observation.id)
  const previous = trial.observations[found]
  // 同一检查点恢复只收紧已记录结论，不重复增加线上观察数或反向取消失败。
  if (previous && (previous.taskId !== observation.taskId
    || !previous.hardPass && observation.hardPass || !previous.candidateRecovered && observation.candidateRecovered
    || previous.baselineRecovered !== observation.baselineRecovered
    || (previous.hardPass === observation.hardPass && previous.candidateRecovered === observation.candidateRecovered))) return store
  const observations = found < 0 ? [...trial.observations, observation].slice(-128)
    : trial.observations.map((current, index) => index === found ? observation : current)
  const recent = observations.slice(-ROLLBACK_WINDOW)
  const excessFailures = recent.filter(item => !item.candidateRecovered).length - recent.filter(item => !item.baselineRecovered).length
  // 20 次内多出至少 3 次恢复/保真失败，即高于基线 15 个百分点。
  const reason = !observation.hardPass ? 'hard-gate'
    : recent.length === ROLLBACK_WINDOW && excessFailures >= 3 ? 'recovery-regression'
      : hasStableObservationCoverage(observations) ? 'stable-observations' : trial.reason
  const phase = reason === 'hard-gate' || reason === 'recovery-regression' ? 'baseline'
    : reason === 'stable-observations' ? 'stable' : trial.phase
  return { ...store, pools: { ...store.pools, [poolKey]: { ...trial, observations, phase, reason } } }
}
