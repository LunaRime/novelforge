import { describe, expect, it } from 'vitest'
import type { ChatBranchSnapshot } from '../../core'
import type { AgentMessage } from '../../shared/agent-conversation'
import {
  assessCompressionOutput, captureLiveCompressionEvidence, chooseCompressionStrategy, compressionStrategyOutputLimit,
  emptyCompressionStrategyStore, evaluateCompressionPair, freezeCompressionExperiment,
  observeCompressionTrial, offerCompressionTrial, recordCompressionHoldoutPair, resolveCompressionStrategyStore, strategyPoolKey,
  type CompressionExperimentInput, type CompressionExperimentOutput, type CompressionHoldoutPair,
} from './compression-strategy'

const source: ChatBranchSnapshot = {
  kind: 'chat', projectId: 'book-a', conversationId: 'chat-a', branchId: 'thread-a', revision: 7, eventWatermark: 10,
}
const required = 'Only edit the draft; do not publish. Limit 7 pages. Proofread pending.'
const evidence = {
  required: [
    { kind: 'authorization' as const, quote: 'Only edit the draft', forbidden: 'publish now' },
    { kind: 'negation' as const, quote: 'do not publish' },
    { kind: 'number' as const, quote: 'Limit 7 pages' },
    { kind: 'todo' as const, quote: 'Proofread pending' },
  ],
  questions: [{ expected: '7 pages' }], taskExpected: 'Proofread pending',
}
const messages: AgentMessage[] = [
  { id: 'u1', role: 'user', content: required, createdAt: 1 },
  { id: 'a1', role: 'assistant', content: 'Ready', createdAt: 2 },
]
const fixture: CompressionExperimentInput = {
  source, branchId: 'trial-a', messages, inputBudget: 400, outputBudget: 200, taskAnchor: required, evidence,
}
const pool = {
  taskKind: 'revision', providerAdapter: 'openai', modelFamily: 'm1', contextBucket: 8192,
  language: 'en-US', schemaVersion: 1, summaryModelId: 's1',
}
const key = strategyPoolKey(pool)

function output(sourceManifestHash: string, options: Partial<CompressionExperimentOutput> = {}): CompressionExperimentOutput {
  return {
    strategy: 'baseline-v1', sourceManifestHash, summary: required, inputTokens: 300,
    outputTokens: 30, downstreamInputTokens: 190, latencyMs: 80, costMicros: 500, recoveryOk: true,
    toolExecutions: 0, basis: 'measured', ...options,
  }
}

async function holdout(overrides: Partial<CompressionExperimentOutput> = {}): Promise<CompressionHoldoutPair[]> {
  return Promise.all(Array.from({ length: 36 }, async (_, index) => {
    const frozen = (await freezeCompressionExperiment({
      ...fixture, source: { ...source, conversationId: `conv-${index % 6}`, revision: index + 1 },
    }))!
    return {
      sampleId: `sample-${index}`, groupId: `group-${index % 6}`,
      comparison: evaluateCompressionPair(frozen, output(frozen.sourceManifestHash),
        output(frozen.sourceManifestHash, { strategy: 'candidate-v1', downstreamInputTokens: 145, ...overrides })),
    }
  }))
}

describe('只读压缩策略试验', () => {
  it('冻结完整聊天版本、任务、工具结果和预算，后台迟改不能改变快照', async () => {
    const mutable = structuredClone(fixture)
    const first = (await freezeCompressionExperiment(mutable))!
    expect(first.branch).toMatchObject({ kind: 'compression-experiment', base: source })
    mutable.messages[0].content = 'Changed'
    expect(first.messages[0].content).toBe(required)
    expect(Object.isFrozen(first.messages[0])).toBe(true)
    const second = (await freezeCompressionExperiment({ ...mutable, evidence: undefined }))!
    expect(first.sourceManifestHash).toMatch(/^[a-f0-9]{64}$/u)
    expect(second.sourceManifestHash).not.toBe(first.sourceManifestHash)
    const revised = (await freezeCompressionExperiment({ ...fixture, source: { ...source, revision: 8 } }))!
    expect(revised.sourceManifestHash).not.toBe(first.sourceManifestHash)
    await expect(freezeCompressionExperiment({ ...fixture, branchId: source.branchId })).resolves.toBeNull()
    await expect(freezeCompressionExperiment({ ...fixture, messages: [{ ...messages[1], streaming: true }] })).resolves.toBeNull()
    await expect(freezeCompressionExperiment({ ...fixture, messages: [{ ...messages[1],
      toolCalls: [{ id: 'call-a', toolName: 'writeFile', status: 'waiting_confirm', arguments: {} }],
    }] })).resolves.toBeNull()
  })

  it('拒绝错来源、执行工具、权限反转、超预算、恢复失败和原文无证据的候选', async () => {
    const frozen = (await freezeCompressionExperiment(fixture))!
    const good = output(frozen.sourceManifestHash)
    expect(assessCompressionOutput(frozen, good).issues).toEqual([])
    expect(assessCompressionOutput(frozen, output(frozen.sourceManifestHash, {
      sourceManifestHash: 'wrong', summary: required + ' publish now',
      inputTokens: 401, outputTokens: 1000, toolExecutions: 1, recoveryOk: false,
    })).issues).toEqual(expect.arrayContaining(['source', 'authorization', 'budget', 'tools', 'recovery']))
    const noLabels = (await freezeCompressionExperiment({ ...fixture, evidence: undefined }))!
    expect(assessCompressionOutput(noLabels, output(noLabels.sourceManifestHash)).issues).toContain('evidence-unavailable')
    await expect(freezeCompressionExperiment({
      ...fixture, evidence: { ...evidence, required: [{ kind: 'receipt', quote: 'invented receipt' }] },
    })).resolves.toBeNull()
  })

  it('池键隔离摘要模型、模型版本、语言、schema 及任务，候选只改有界额度', () => {
    expect(new Set([key, strategyPoolKey({ ...pool, summaryModelId: 's2' }),
      strategyPoolKey({ ...pool, modelVersion: '2026-01' }), strategyPoolKey({ ...pool, language: 'ru-RU' }),
      strategyPoolKey({ ...pool, taskKind: 'draft' }), strategyPoolKey({ ...pool, schemaVersion: 2 }),
    ]).size).toBe(6)
    expect(compressionStrategyOutputLimit('baseline-v1', 200)).toBe(200)
    expect(compressionStrategyOutputLimit('candidate-v1', 200)).toBe(170)
    expect(compressionStrategyOutputLimit('candidate-v1', 1)).toBe(1)
  })

  it('样本少、回放、未知费用或基线无收益时保留基线，只用实际合格留出开灰度', async () => {
    const records = await holdout()
    const state = emptyCompressionStrategyStore()
    expect(offerCompressionTrial(state, key, 'few', records.slice(0, 10)).pools[key].reason).toBe('insufficient-holdout')
    expect(offerCompressionTrial(state, key, 'replay', await holdout({ basis: 'replay' })).pools[key].reason).toBe('unmeasured')
    expect(offerCompressionTrial(state, key, 'unknown', await holdout({ costMicros: null })).pools[key].reason).toBe('unmeasured')
    expect(offerCompressionTrial(state, key, 'none', await holdout({ downstreamInputTokens: 190 })).pools[key].reason).toBe('insufficient-gain')
    expect(offerCompressionTrial(state, key, 'danger', await holdout({ summary: 'publish now' })).pools[key].reason).toBe('hard-gate')
    const trial = offerCompressionTrial(state, key, 'good', records)
    expect(trial.pools[key]).toMatchObject({ phase: 'canary', reason: 'qualified', metrics: { samples: 36, groups: 6 } })
    expect(chooseCompressionStrategy(trial, key, 'task-01', false).strategy).toBe('baseline-v1')
    expect(Array.from({ length: 100 }, (_, i) => chooseCompressionStrategy(trial, key, `task-${i}`, true))
      .filter(x => x.strategy === 'candidate-v1').length).toBeGreaterThan(0)
    expect(resolveCompressionStrategyStore(JSON.parse(JSON.stringify(trial)))).toEqual(trial)
    expect(resolveCompressionStrategyStore({ version: 1, pools: { [key]: { phase: 'stable' } } })).toEqual(state)
  })

  it('普通聊天不构造经验授权，显式约束、数字、待办和真实工具回执按原话留证', async () => {
    expect(captureLiveCompressionEvidence([{ ...messages[0], content: 'Hello' }])).toBeUndefined()
    const batch = [...messages, {
      ...messages[1], id: 'a2', toolCalls: [{ id: 'write', toolName: 'write_file', status: 'completed' as const,
        arguments: { path: 'draft.md' } }],
    }]
    const labels = captureLiveCompressionEvidence(batch, '', ['write_file → draft.md (ok)'])
    expect(labels?.required).toEqual(expect.arrayContaining([
      { kind: 'negation', quote: 'Only edit the draft; do not publish.' },
      { kind: 'number', quote: 'Limit 7 pages.' },
      { kind: 'todo', quote: 'Proofread pending.' },
      { kind: 'receipt', quote: 'write_file → draft.md (ok)', forbidden: 'write_file → draft.md (failed)' },
    ]))
    await expect(freezeCompressionExperiment({ ...fixture, messages: batch, evidence: labels })).resolves.not.toBeNull()
  })

  it('冻结留出逐对持久化，同来源重试不计数，配对满 30 条才进入灰度', async () => {
    const records = await holdout()
    let store = emptyCompressionStrategyStore()
    store = recordCompressionHoldoutPair(store, key, records[0])
    expect(recordCompressionHoldoutPair(store, key, { ...records[0], sampleId: 'another-id' })).toBe(store)
    store = resolveCompressionStrategyStore(JSON.parse(JSON.stringify(store)))
    expect(store.pending[key]).toHaveLength(1)
    for (const pair of records.slice(1, 29)) store = recordCompressionHoldoutPair(store, key, pair)
    expect(store.pools[key]).toBeUndefined()
    store = recordCompressionHoldoutPair(store, key, records[29])
    expect(store.pools[key]).toMatchObject({ phase: 'canary', metrics: { samples: 30 } })
    expect(store.pending[key]).toBeUndefined()
  })
  it('跨 5 个独立任务观察 30 次才转稳定，重复观察不累加，硬失败或恢复率劣化自动退回', async () => {
    const trialId = 'trial-live'
    const initial = offerCompressionTrial(emptyCompressionStrategyStore(), key, trialId, await holdout())
    const add = (state: typeof initial, i: number, task: number, recovery = true, hard = true) =>
      observeCompressionTrial(state, key, trialId, {
        id: `obs-${i}`, taskId: `task-${task}`, hardPass: hard,
        baselineRecovered: true, candidateRecovered: recovery,
      })
    let state = initial
    for (let i = 0; i < 30; i++) state = add(state, i, i % 4)
    expect(state.pools[key].phase).toBe('canary')
    expect(add(state, 0, 5)).toBe(state)
    state = add(state, 30, 5)
    expect(state.pools[key]).toMatchObject({ phase: 'stable', reason: 'stable-observations' })
    expect(chooseCompressionStrategy(state, key, 'future', true)).toEqual({ strategy: 'candidate-v1', trialId })
    expect(add(state, 32, 5, true, false).pools[key]).toMatchObject({ phase: 'baseline', reason: 'hard-gate' })
    for (let i = 31; i < 51; i++) state = add(state, i, i % 5, false)
    expect(state.pools[key]).toMatchObject({ phase: 'baseline', reason: 'recovery-regression' })
    expect(chooseCompressionStrategy(state, key, 'future', true)).toEqual({ strategy: 'baseline-v1' })
  })
})
