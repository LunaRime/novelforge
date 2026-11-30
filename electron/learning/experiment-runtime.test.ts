import { EventEmitter } from 'node:events'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { net, powerMonitor } from 'electron'
import { defaultLearningExperimentSettings } from '../../src/shared/learning-experiments'
import { interruptPaidLearning, setLearningInstallPreparing } from './experiment-availability'
import { learningExperimentSettings, registerLearningExperimentLifecycle, runPaidLearning } from './experiment-runtime'

const ports = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  resolve: vi.fn(),
  stream: vi.fn(),
  window: { activeCount: 0, queueLength: 0 },
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    app: new Emitter(),
    net: { isOnline: vi.fn(() => true) },
    powerMonitor: Object.assign(new Emitter(), { isOnBatteryPower: vi.fn(() => false) }),
  }
})
vi.mock('node:sqlite', async importOriginal => {
  const { DatabaseSync } = await importOriginal<typeof import('node:sqlite')>()
  return { DatabaseSync: class extends DatabaseSync { constructor() { super(':memory:') } } }
})
vi.mock('../controllers/llm-controller', () => ({ getModelConfig: ports.resolve }))
vi.mock('../llm/llm-factory', () => ({ LLMFactory: { getProvider: () => ({ generateStream: ports.stream }) } }))
vi.mock('../utils/concurrency-controller', () => ({ llmConcurrencyController: ports.window }))
vi.mock('../utils/config-utils', () => ({
  GLOBAL_CONFIG_PATH: 'unused-config', NOVELFORGE_HOME: 'unused-home', DEFAULT_GLOBAL_CONFIG: {},
  readJsonFile: () => structuredClone(ports.config),
  writeJsonFile: (_path: string, data: Record<string, unknown>) => { ports.config = structuredClone(data) },
}))

const job = { kind: 'experience' as const, modelId: 'summary', input: 'evidence', sourceKey: 'runtime-test' }
const enabled = { ...defaultLearningExperimentSettings, paidExperience: true }
const model = {
  id: 'summary', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', name: 'test',
  modelName: 'gpt-4o-mini', purposes: ['summary'], maxTokens: 500,
}

beforeAll(registerLearningExperimentLifecycle)
beforeEach(() => {
  ports.config = { compactionLearning: { version: 1, enabled: true }, proxy: { enabled: false } }
  ports.resolve.mockReset().mockReturnValue(model)
  ports.stream.mockReset().mockImplementation(async (_model, _messages, options) => { options.onDone('candidate') })
  ports.window.activeCount = 0
  ports.window.queueLength = 0
  vi.mocked(net.isOnline).mockReturnValue(true)
  vi.mocked(powerMonitor.isOnBatteryPower).mockReturnValue(false)
})

describe('工作台学习出站入口', () => {
  it('旧开关保留但不授权，离线、前台、安装或电池状态不会使用额度', async () => {
    await expect(runPaidLearning(job)).resolves.toMatchObject({ reason: 'disabled' })
    expect(learningExperimentSettings(enabled).settings).toEqual(enabled)
    expect(ports.config.compactionLearning).toMatchObject({ enabled: true })
    expect(ports.config.proxy).toMatchObject({ enabled: false })
    vi.mocked(net.isOnline).mockReturnValue(false)
    await expect(runPaidLearning(job)).resolves.toMatchObject({ reason: 'paused' })
    vi.mocked(net.isOnline).mockReturnValue(true)
    ports.window.activeCount = 1
    await expect(runPaidLearning(job)).resolves.toMatchObject({ reason: 'paused' })
    ports.window.activeCount = 0
    setLearningInstallPreparing(true)
    try { await expect(runPaidLearning(job)).resolves.toMatchObject({ reason: 'paused' }) }
    finally { setLearningInstallPreparing(false) }
    vi.mocked(powerMonitor.isOnBatteryPower).mockReturnValue(true)
    await expect(runPaidLearning(job)).resolves.toMatchObject({ reason: 'paused' })
    expect(ports.stream).not.toHaveBeenCalled()
    expect(learningExperimentSettings().usage.experienceCalls).toBe(0)
  })

  it('自建网关不冒用参考价，授权修改后取消，前台调用也会中断迟到结果', async () => {
    learningExperimentSettings({ ...enabled, dailyLimitUsdMicros: 99_000 })
    ports.resolve.mockReturnValueOnce({ ...model, baseUrl: 'https://gateway.example.test', modelName: model.modelName })
    await expect(runPaidLearning(job)).resolves.toMatchObject({ reason: 'unpriced' })

    ports.stream.mockImplementation(async (_model, _messages, options) => {
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }))
      options.onDone('stale suggestion')
    })
    const pending = runPaidLearning(job)
    expect(learningExperimentSettings().usage.inFlight).toBe(true)
    learningExperimentSettings(defaultLearningExperimentSettings)
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' })
    expect(learningExperimentSettings().usage.inFlight).toBe(false)
    expect(learningExperimentSettings().usage.experienceCalls).toBe(1)

    learningExperimentSettings(enabled)
    const next = runPaidLearning({ ...job, sourceKey: 'foreground' })
    interruptPaidLearning()
    await expect(next).resolves.toMatchObject({ status: 'cancelled' })
    expect(ports.stream).toHaveBeenCalledTimes(2)
  })

  it('过期设置快照不会把另一个窗口关闭的付费开关重新打开', () => {
    learningExperimentSettings(enabled)
    const firstWindow = learningExperimentSettings().settings
    const secondWindow = learningExperimentSettings().settings
    learningExperimentSettings({ ...firstWindow, paidExperience: false }, firstWindow)
    expect(() => learningExperimentSettings({ ...secondWindow, automaticExperienceActivation: true }, secondWindow))
      .toThrow('learning-settings-changed')
    expect(learningExperimentSettings().settings).toMatchObject({ paidExperience: false, automaticExperienceActivation: false })
  })
  it('系统挂起时即刻中止后到的候选，恢复后才允许新任务', async () => {
    learningExperimentSettings(enabled)
    const systemPower = powerMonitor as unknown as EventEmitter
    systemPower.emit('suspend')
    await expect(runPaidLearning({ ...job, sourceKey: 'fresh' })).resolves.toMatchObject({ reason: 'paused' })
    systemPower.emit('resume')
    await expect(runPaidLearning({ ...job, sourceKey: 'fresh' })).resolves.toMatchObject({ status: 'completed' })
  })
})
