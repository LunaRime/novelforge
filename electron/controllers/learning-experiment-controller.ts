import type { LearningExperimentKind, LearningExperimentRequest, LearningExperimentSettings } from '../../src/shared/learning-experiments'
import {
  cancelPaidLearning, learningExperimentSettings, registerLearningExperimentLifecycle, runPaidLearning,
} from '../learning/experiment-runtime'
import { guardedHandle } from '../security/ipc-guard'
import { canRunCompressionTrial } from '../learning/compression-strategy-state'

export function registerLearningExperimentController(): void {
  registerLearningExperimentLifecycle()
  guardedHandle('learning-experiment:settings', (_event, settings?: LearningExperimentSettings, expected?: LearningExperimentSettings) =>
    learningExperimentSettings(settings, expected))
  guardedHandle('learning-experiment:run', (event, request: LearningExperimentRequest) => {
    // 通用渲染入口只接压缩试验。经验模型调用只能接真实候选的主进程端口。
    if (request?.kind !== 'strategy') return { status: 'skipped', reason: 'invalid-input' } as const
    const admittedTrial = request.trial !== undefined && canRunCompressionTrial(request)
    if (request.trial !== undefined && !admittedTrial) return { status: 'skipped', reason: 'disabled' } as const
    const owner = event.sender.id
    const cancel = () => { cancelPaidLearning('strategy', owner) }
    event.sender.once('destroyed', cancel)
    return runPaidLearning(request, owner, admittedTrial).finally(() => { event.sender.removeListener('destroyed', cancel) })
  })
  guardedHandle('learning-experiment:cancel', (event, kind: LearningExperimentKind) => {
    return (kind === 'strategy' || kind === 'experience') && cancelPaidLearning(kind, event.sender.id)
  })
}
