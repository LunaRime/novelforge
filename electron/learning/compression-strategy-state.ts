import { join } from 'node:path'
import {
  chooseCompressionStrategy, emptyCompressionStrategyStore, observeCompressionTrial,
  recordCompressionHoldoutPair, resolveCompressionStrategyStore, type CompressionStrategyUpdate,
} from '../../src/services/agent/compression-strategy'
import { resolveLearningExperimentSettings, type LearningExperimentRequest } from '../../src/shared/learning-experiments'
import type { GlobalConfig } from '../../src/shared/ipc-channels'
import { DEFAULT_GLOBAL_CONFIG, GLOBAL_CONFIG_PATH, NOVELFORGE_HOME, readJsonFile, writeJsonFile } from '../utils/config-utils'

const STRATEGIES_PATH = join(NOVELFORGE_HOME, 'compression-strategies.json')

export function compressionStrategyState(update?: CompressionStrategyUpdate) {
  const existing = resolveCompressionStrategyStore(readJsonFile<unknown>(STRATEGIES_PATH, null))
  const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
  const settings = resolveLearningExperimentSettings(config.learningExperiments)
  const enabled = settings.paidStrategy && settings.dailyLimitUsdMicros !== 0
  // 只保存受控指标。项目正文和候选摘要离开试验后不再保留。
  const next = update?.kind === 'observe'
    ? observeCompressionTrial(existing, update.poolKey, update.trialId, update.observation)
    : update?.kind === 'pair' && enabled
      ? recordCompressionHoldoutPair(existing, update.poolKey, update.pair)
      : existing
  if (next !== existing) writeJsonFile(STRATEGIES_PATH, next)
  return enabled ? next : emptyCompressionStrategyStore()
}

/** 只有主进程持有的已准入试用可跳过普通影子采样，调用仍走同一份预算。 */
export function canRunCompressionTrial(request: LearningExperimentRequest): boolean {
  const trial = request.trial
  if (!trial || typeof trial.poolKey !== 'string' || trial.poolKey.length > 2048
    || typeof trial.trialId !== 'string' || typeof trial.taskId !== 'string' || !trial.taskId || trial.taskId.length > 256) return false
  const state = compressionStrategyState()
  const choice = chooseCompressionStrategy(state, trial.poolKey, trial.taskId, true)
  const scopedModel = state.pools[trial.poolKey] ? JSON.parse(trial.poolKey)[7] : undefined
  return choice.strategy === 'candidate-v1' && choice.trialId === trial.trialId && scopedModel === request.modelId
}
