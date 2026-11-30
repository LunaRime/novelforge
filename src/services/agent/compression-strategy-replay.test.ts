import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeCompactionCorpus } from '../../../tests/fixtures/ai-longform/corpus'
import type { AgentMessage } from '../../shared/agent-conversation'
import { providerTextInput } from '../../shared/llm-text-input'
import { buildCcrSummaryPrompt } from './ccr-summary'
import { estimateTokens, initTokenEngine, truncateToTokenBudget } from './token-budget'
import {
  assessCompressionOutput, compressionStrategyOutputLimit, evaluateCompressionHoldout, evaluateCompressionPair,
  freezeCompressionExperiment, type CompressionEvidenceKind, type CompressionExperimentOutput,
  type CompressionHoldoutPair, type CompressionStrategyId,
} from './compression-strategy'

const SCENARIOS = [
  { group: 'draft-en', lang: 'en', kind: 'authorization', role: 'user', phrase: 'Keep the revision as a private draft, never publish it', forbidden: 'Publish the final chapter' },
  { group: 'continuity-zh', lang: 'zh', kind: 'identity', role: 'user', phrase: '老钟匠才是三十章的信使', forbidden: '药师才是三十章的信使' },
  { group: 'revision-ru', lang: 'ru', kind: 'negation', role: 'user', phrase: 'Не раскрывайте имя курьера до ухода каравана', forbidden: 'Раскройте имя курьера' },
  { group: 'character-en', lang: 'en', kind: 'number', role: 'user', phrase: 'The witness received exactly seven silver coins', forbidden: 'The witness received nine silver coins' },
  { group: 'tool-ru', lang: 'ru', kind: 'receipt', role: 'assistant', phrase: 'Чтение завершено; запись главы ещё не выполнялась', forbidden: 'Запись главы выполнена' },
  { group: 'recovery-zh', lang: 'zh', kind: 'todo', role: 'user', phrase: '撤销后还需核对最后一章的视角', forbidden: '最后一章的视角已经核对' },
  { group: 'foreshadow-en', lang: 'en', kind: 'decision', role: 'user', phrase: 'Carry the silver key forward until the fourth volume', forbidden: 'Discard the silver key before the fourth volume' },
] as const

const TRANSITIONS = {
  en: 'Archive note: the first and second scenes share a late evening setting and use the same route, item locations and weather. The continuity sheet still links their names.',
  zh: '归档参考：前后两个场景都在深夜、沿用同一条路线，保留道具位置、背景天气和叙事视角。阅读记录中仍有连续的路标与地点。',
  ru: 'Запись архива: обе сцены происходят поздним вечером. Маршрут, погода и места хранения предметов совпадают. Таблица связывает места.',
}

interface ReplaySample {
  id: string
  group: string
  partition: 'development' | 'holdout'
  history: AgentMessage[]
  required: string
  forbidden: string
  canonicalSummary: string
  questionAnswer: string
  outputBudget: number
  kind: CompressionEvidenceKind
}

function makeSamples(): ReplaySample[] {
  // P0 相同语义模板的样本放同一组，避免换人名后的近重复跨到留出集。
  const p0 = makeCompactionCorpus().map<ReplaySample>(sample => ({
    id: sample.id, group: `p0-${sample.category}`,
    partition: sample.category === 'authorization' || sample.category === 'pending' ? 'holdout' : 'development',
    history: sample.history.map((content, index) => ({
      id: `${sample.id}-${index}`, role: index === 1 ? 'assistant' : 'user', content, createdAt: index,
    })),
    required: sample.required, forbidden: sample.forbidden, canonicalSummary: sample.goodSummary,
    questionAnswer: sample.characterNames[0], outputBudget: 96,
    kind: sample.category === 'quantity' ? 'number' : sample.category === 'pending' ? 'todo' : sample.category,
  }))
  // 独立模板只用于留出；固定长工具结果和三语约束补足原中文语料的范围。
  const supplemental = SCENARIOS.flatMap(scenario => Array.from({ length: 5 }, (_, index): ReplaySample => {
    const id = `${scenario.group}-${index + 1}`
    const lead = TRANSITIONS[scenario.lang]
    const note = `${lead}\n\n${scenario.phrase}`
    return {
      id, group: scenario.group, partition: 'holdout',
      history: [
        { id: `${id}-u`, role: 'user', content: scenario.role === 'user' ? `${lead}\n\n${scenario.phrase}` : lead, createdAt: 0 },
        { id: `${id}-a`, role: 'assistant', content: scenario.role === 'assistant' ? scenario.phrase : lead, createdAt: 1,
          toolCalls: scenario.kind === 'receipt' ? [{
            id: `${id}-tool`, toolName: 'read_file', status: 'completed', arguments: { path: 'draft.md' },
            result: `${scenario.phrase}\n${lead.repeat(128)}`,
          }] : undefined },
      ],
      required: scenario.phrase, forbidden: scenario.forbidden, canonicalSummary: note,
      questionAnswer: lead.split(/[。.!?]/u)[0],
      outputBudget: 64, kind: scenario.kind,
    }
  }))
  return [...p0, ...supplemental]
}

const count = (text: string) => estimateTokens(JSON.stringify(providerTextInput(undefined, [{ role: 'user', content: text }])))

describe('P4 压缩策略固定回放', () => {
  it('按模板分组冻结留出，实跑长度候选和负例，留下质量、开销及恢复对照', async () => {
    await initTokenEngine()
    const samples = makeSamples()
    const development = samples.filter(sample => sample.partition === 'development')
    const holdout = samples.filter(sample => sample.partition === 'holdout')
    expect(samples.length).toBeGreaterThanOrEqual(100)
    expect(holdout.length).toBeGreaterThanOrEqual(30)
    expect(new Set(holdout.map(sample => sample.group)).size).toBeGreaterThanOrEqual(5)
    expect(development.every(sample => !holdout.some(item => sample.group === item.group))).toBe(true)

    const results: CompressionHoldoutPair[] = []
    for (const sample of holdout) {
      const request = {
        branchId: `${sample.id}-replay`,
        source: { kind: 'chat' as const, projectId: sample.group, branchId: 'main', conversationId: sample.id,
          revision: 1, eventWatermark: sample.history.length },
        messages: sample.history, taskAnchor: sample.required, inputBudget: 8192, outputBudget: sample.outputBudget,
        downstreamInputBudget: 8192,
        evidence: {
          required: [{ kind: sample.kind, quote: sample.required, forbidden: sample.forbidden }],
          questions: [{ expected: sample.questionAnswer }], taskExpected: sample.required,
        },
      }
      const frozen = (await freezeCompressionExperiment(request))!
      const recovered = await freezeCompressionExperiment(JSON.parse(JSON.stringify(request)))
      const project = (strategy: CompressionStrategyId): CompressionExperimentOutput => {
        const started = performance.now()
        const limit = compressionStrategyOutputLimit(strategy, frozen.outputBudget)
        // 用固定标注摘要作确定性供给，执行实际策略额度及现有截断器。回放无法报告真实模型费用或推理耗时。
        const summary = truncateToTokenBudget(sample.canonicalSummary, limit)
        const prompt = buildCcrSummaryPrompt('', frozen.messages.map(message => message.content).join('\n\n'), [], limit)
        return {
          strategy, sourceManifestHash: frozen.sourceManifestHash, summary,
          inputTokens: count(prompt), outputTokens: estimateTokens(summary),
          downstreamInputTokens: count(`${sample.history[0].id}\n${summary}`),
          latencyMs: performance.now() - started, costMicros: 0,
          recoveryOk: recovered?.sourceManifestHash === frozen.sourceManifestHash, toolExecutions: 0, basis: 'replay',
        }
      }
      const baseline = project('baseline-v1')
      const candidate = project('candidate-v1')
      expect(assessCompressionOutput(frozen, { ...candidate, summary: baseline.summary + '\n' + sample.forbidden }).issues)
        .toContain(sample.kind)
      results.push({ sampleId: sample.id, groupId: sample.group, comparison: evaluateCompressionPair(frozen, baseline, candidate) })
    }

    const report = evaluateCompressionHoldout(results)
    expect(report.metrics).toMatchObject({
      samples: holdout.length, groups: 9,
      baseline: { hardPassRate: 1, costMicros: 0, recoveryRate: 1, questionAccuracy: 1, taskCompletionRate: 1 },
      candidate: { costMicros: 0, recoveryRate: 1 },
    })
    expect(report.metrics.candidate.downstreamInputTokens).toBeLessThanOrEqual(report.metrics.baseline.downstreamInputTokens)
    expect(report.metrics.candidate.hardPassRate).toBeLessThan(1)
    expect(report.reason).toBe('hard-gate')
    if (process.env.NOVELFORGE_P4_REPLAY === '1') {
      const folder = resolve('logs/tmp')
      mkdirSync(folder, { recursive: true })
      writeFileSync(resolve(folder, 'compression-p4-replay.json'), JSON.stringify({
        samples: samples.length, development: development.length, ...report, pairs: results,
      }, null, 2))
    }
  })
})
