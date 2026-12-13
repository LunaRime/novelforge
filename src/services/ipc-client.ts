/**
 * 渲染进程的 IPC 客户端 — 类型安全的主进程通信封装
 *
 * 用法：
 *   import { ipc } from '@/services/ipc-client'
 *   const result = await ipc.invoke('project:create', { name: '...' })
 */
import type {
  AllInvokeChannels,
  AllEventChannels,
  InvokeChannel,
  EventChannel,
} from '../shared/ipc-channels'
import { t } from '../shared/locale'
import { IPC_CHANNEL_POLICY } from '../shared/ipc-policy'

/** 从 preload 暴露的 novelforgeAPI */
interface NovelForgeAPI {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  on: (channel: string, callback: (...args: unknown[]) => void) => () => void
  once: (channel: string, callback: (...args: unknown[]) => void) => void
  send: (channel: string, ...args: unknown[]) => void
  setZoomLevel: (level: number) => void
  setZoomFactor: (factor: number) => void
  getZoomLevel: () => number
}

/** 获取 novelforgeAPI（由 preload 注入到 window） */
function getAPI(): NovelForgeAPI {
  const api = (window as unknown as { novelforgeAPI: NovelForgeAPI }).novelforgeAPI
  if (!api) {
    // 浏览器模式下的降级处理（开发时直接浏览器打开的情况）
    console.warn('[NovelForge IPC] novelforgeAPI 未注入，可能不在 Electron 环境中运行')
    return {
      invoke: async () => { throw new Error(t('error.notElectron')) },
      on: () => () => {},
      once: () => {},
      send: () => {},
      setZoomLevel: () => {},
      setZoomFactor: () => {},
      getZoomLevel: () => 0,
    }
  }
  return api
}

/** IPC 调用默认超时（毫秒），防止主进程挂起时渲染进程永久等待 */
const IPC_TIMEOUT_MS = 30000

let pendingUpdateWrites = 0
let updateWritesFrozen = false
const updateWriteWaiters = new Set<() => void>()

/** 仅在主进程请求真正结束后唤醒安装屏障，调用方的超时不能提前放行。 */
function finishUpdateWrite(): void {
  pendingUpdateWrites--
  if (pendingUpdateWrites === 0) {
    for (const notify of updateWriteWaiters) notify()
  }
}

/** 安装屏障只冻结会写数据或新启动生成的调用，检查与安装控制通道仍可运行。 */
function requiresUpdateWritePermit(channel: InvokeChannel): boolean {
  const authority = IPC_CHANNEL_POLICY[channel].authority
  return authority === 'write-project' || authority === 'write-global' || authority === 'destructive' ||
    channel === 'artwork:command' || channel === 'sites:submit' || channel === 'sites:pull' || channel === 'llm:generate' || channel === 'llm:generate-stream' || channel === 'mcp:call-tool'
}

/** 超时错误 */
class IPCTimeoutError extends Error {
  constructor(channel: string, timeoutMs: number) {
    super(t('error.ipcTimeout').replace('{s}', String(timeoutMs / 1000)).replace('{channel}', channel))
    this.name = 'IPCTimeoutError'
  }
}

/** 类型安全的 IPC 客户端 */
export const ipc = {
  /**
   * 调用主进程并等待返回值（类型安全）
   *
   * 内置超时保护：默认 30 秒超时，防止主进程挂起时渲染进程永久卡死。
   *
   * @example
   * const result = await ipc.invoke('project:create', { name: '我的小说', path: '/path', genre: '玄幻', targetAudience: '男频' })
   */
  invoke: async <C extends InvokeChannel>(
    channel: C,
    ...args: AllInvokeChannels[C]['args']
  ): Promise<AllInvokeChannels[C]['return']> => {
    const tracked = requiresUpdateWritePermit(channel)
    if (tracked && updateWritesFrozen) throw new Error(t('update.preparing'))
    if (tracked) pendingUpdateWrites++
    let request: Promise<AllInvokeChannels[C]['return']>
    try { request = Promise.resolve(getAPI().invoke(channel, ...args) as Promise<AllInvokeChannels[C]['return']>) }
    catch (error) { request = Promise.reject(error) }
    if (tracked) {
      // 超时只结束调用方等待，不会取消主进程写入；计数必须等真实请求结束才下降。
      void request.then(finishUpdateWrite, finishUpdateWrite)
    }
    // 仅在开发模式下记录详细 IPC 日志，避免生产环境日志噪音和敏感数据泄露
    if (process.env.NODE_ENV === 'development') {
      performance.mark(`ipc:${channel}:start`)
    }

    // 超时计时器在 settle 后清理，避免 dangling timer（超时本身不取消主进程请求——副作用型调用方需自行防重）
    let timer: ReturnType<typeof setTimeout> | undefined
    let result: AllInvokeChannels[C]['return']
    try {
      result = await Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new IPCTimeoutError(channel, IPC_TIMEOUT_MS)), IPC_TIMEOUT_MS)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }

    if (process.env.NODE_ENV === 'development') {
      performance.mark(`ipc:${channel}:end`)
      const measure = performance.measure(`ipc:${channel}`, `ipc:${channel}:start`, `ipc:${channel}:end`)
      console.debug(`[ipc-client] ${channel} — ${measure.duration.toFixed(1)}ms`)
    }
    return result
  },

  /**
   * 监听主进程推送的事件（返回取消订阅函数）
   *
   * @example
   * const unsub = ipc.on('llm:stream-chunk', (data) => console.log(data.chunk))
   * // 组件卸载时取消
   * unsub()
   */
  on: <C extends EventChannel>(
    channel: C,
    callback: (data: AllEventChannels[C]) => void,
  ): (() => void) => {
    return getAPI().on(channel, callback as (...args: unknown[]) => void)
  },

  /** 一次性监听 */
  once: <C extends EventChannel>(
    channel: C,
    callback: (data: AllEventChannels[C]) => void,
  ) => {
    getAPI().once(channel, callback as (...args: unknown[]) => void)
  },

  /** 单向发送（无返回值） */
  send: (channel: string, ...args: unknown[]) => {
    getAPI().send(channel, ...args)
  },

  /** 所有在途写入完成后才可冻结新的写入，防止安装与保存竞跑。 */
  freezeUpdateWrites: (): boolean => {
    if (pendingUpdateWrites > 0) return false
    updateWritesFrozen = true
    return true
  },
  /** 在有限时间内等待已发出的写入，超时仍由主进程拒绝安装。 */
  waitForUpdateWrites: (timeoutMs: number): Promise<boolean> => {
    if (pendingUpdateWrites === 0) return Promise.resolve(true)
    return new Promise(resolve => {
      const done = (settled: boolean) => {
        clearTimeout(timer)
        updateWriteWaiters.delete(onSettled)
        resolve(settled)
      }
      const onSettled = () => done(true)
      const timer = setTimeout(() => done(false), timeoutMs)
      updateWriteWaiters.add(onSettled)
    })
  },
  releaseUpdateWrites: (): void => { updateWritesFrozen = false },
  get pendingUpdateWrites(): number { return pendingUpdateWrites },

  /** 是否在 Electron 环境中 */
  get isElectron(): boolean {
    return !!(window as unknown as { novelforgeAPI: NovelForgeAPI }).novelforgeAPI
  },

  /** 设置窗口缩放级别 */
  setZoomLevel: (level: number) => {
    getAPI().setZoomLevel(level)
  },

  /** 设置绝对缩放比例 */
  setZoomFactor: (factor: number) => {
    getAPI().setZoomFactor(factor)
  },

  /** 获取当前缩放级别 */
  getZoomLevel: () => {
    return getAPI().getZoomLevel()
  }
}
