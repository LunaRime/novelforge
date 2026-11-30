import { app, net, powerMonitor } from 'electron'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  resolveLearningExperimentSettings, type LearningExperimentKind, type LearningExperimentRequest,
  type LearningExperimentResult, type LearningExperimentSettings, type LearningExperimentSettingsView,
} from '../../src/shared/learning-experiments'
import { learningModelPrices } from '../../src/shared/model-prices'
import type { GlobalConfig } from '../../src/shared/ipc-channels'
import { getModelConfig } from '../controllers/llm-controller'
import { LLMFactory } from '../llm/llm-factory'
import { DEFAULT_GLOBAL_CONFIG, GLOBAL_CONFIG_PATH, NOVELFORGE_HOME, readJsonFile, writeJsonFile } from '../utils/config-utils'
import { llmConcurrencyController } from '../utils/concurrency-controller'
import { isLearningInstallPreparing, observeLearningInterrupt } from './experiment-availability'
import { LearningExperimentBudget } from './experiment-budget'
import { LearningExperimentService } from './experiment-service'

let usageBudget: LearningExperimentBudget | undefined
let powerSuspended = false

function budget(): LearningExperimentBudget {
  if (!usageBudget) {
    const database = new DatabaseSync(join(NOVELFORGE_HOME, 'learning-budget.db'))
    try {
      usageBudget = new LearningExperimentBudget(database)
    } catch (error) {
      database.close()
      throw error
    }
  }
  return usageBudget
}

function config(): GlobalConfig {
  return readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
}

function readSettings(): LearningExperimentSettings {
  return resolveLearningExperimentSettings(config().learningExperiments)
}

const service = new LearningExperimentService({
  budget, readSettings,
  isPaused: () => isLearningInstallPreparing() || powerSuspended || !net.isOnline() || powerMonitor.isOnBatteryPower() ||
    llmConcurrencyController.activeCount > 0 || llmConcurrencyController.queueLength > 0,
  resolveModel: id => {
    const model = getModelConfig(id)
    if (!model?.purposes.some(purpose => purpose !== 'embedding')) return null
    const provider = LLMFactory.getProvider(model)
    return {
      outputLimit: model.maxTokens, prices: learningModelPrices(model),
      generate: (messages, options) => provider.generateStream(model, messages, options),
    }
  },
})

export function registerLearningExperimentLifecycle(): void {
  observeLearningInterrupt(() => { service.cancel() })
  powerMonitor.on('suspend', () => {
    powerSuspended = true
    service.cancel()
  })
  powerMonitor.on('resume', () => { powerSuspended = false })
  powerMonitor.on('on-battery', () => { service.cancel() })
  app.on('before-quit', () => { service.cancel() })
}

export function learningExperimentSettings(
  value?: LearningExperimentSettings, expected?: LearningExperimentSettings,
): LearningExperimentSettingsView {
  if (value !== undefined) {
    const existing = config()
    if (expected !== undefined && JSON.stringify(resolveLearningExperimentSettings(expected))
      !== JSON.stringify(resolveLearningExperimentSettings(existing.learningExperiments))) throw new Error('learning-settings-changed')
    const settings = resolveLearningExperimentSettings(value)
    // 独立更新，不从旧压缩开关推导收费授权；同步持久化后停止进行中的候选。
    writeJsonFile(GLOBAL_CONFIG_PATH, { ...existing, learningExperiments: settings })
    service.cancel()
  }
  return { settings: readSettings(), usage: budget().usage(new Date()) }
}

/** 项目经验端口在解析实际候选、核验证据和作品作用域后调用。 */
export function runPaidLearning(request: LearningExperimentRequest, owner?: number, admittedTrial = false): Promise<LearningExperimentResult> {
  return service.run(request, owner, admittedTrial)
}

export function cancelPaidLearning(kind: LearningExperimentKind, owner: number): boolean {
  return service.cancel(kind, owner)
}
