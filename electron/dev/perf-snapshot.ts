import { PROJECT_DATABASE_FILE } from '../../src/shared/project-paths'
/**
 * 开发者控制台 — 性能快照（主进程 + 项目 DB + 日志）。
 *
 * 只读、低开销：event loop delay 用 perf_hooks 直方图；DB 只 stat 文件，不打开连接。
 */
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { getCurrentProjectPath } from '../database'
import { getProjectDataDir, APP_CONFIG_HOME } from '../utils/config-utils'
import type { DevPerfSnapshot } from '../../src/shared/ipc-channels'

const loopDelay = monitorEventLoopDelay({ resolution: 20 })
let release: NodeJS.Timeout | undefined
let cached: DevPerfSnapshot['logs'] | undefined
let scanning: Promise<DevPerfSnapshot['logs']> | undefined
let collecting: Promise<DevPerfSnapshot> | undefined

/** 多个窗口共用采样周期。没有续订的窗口（包括异常退出）不会留下常驻计时器。 */
function sampleDelay() {
  if (release) clearTimeout(release)
  else loopDelay.enable()
  release = setTimeout(() => {
    loopDelay.disable()
    loopDelay.reset()
    release = undefined
  }, 5000)
  release.unref()
  const delay = loopDelay.mean / 1e6
  loopDelay.reset()
  return Number.isFinite(delay) ? delay : 0
}

async function safeStat(file: string) {
  try { return (await fs.promises.stat(file)).size } catch { return 0 }
}

/** 仅遍历固定日志根目录下的普通文件。限制同时提交的文件系统请求，留出前台读写机会。 */
async function scanLogs(dir: string) {
  let files = 0
  let bytes = 0
  const pending = [dir]
  while (pending.length) {
    const folder = pending.pop()!
    try {
      const entries = await fs.promises.readdir(folder, { withFileTypes: true })
      for (let i = 0; i < entries.length; i += 16) {
        await Promise.all(entries.slice(i, i + 16).map(async entry => {
          const target = path.join(folder, entry.name)
          if (entry.isDirectory()) pending.push(target)
          else if (entry.isFile() && entry.name.endsWith('.log')) {
            files++
            // 等待读取后再累加，避免并发回调覆盖彼此的计数。
            const size = await safeStat(target)
            bytes += size
          }
        }))
      }
    } catch { /* 日志轮转或目录不可读时保留其余统计。 */ }
  }
  return { dir, files, bytes, sampledAt: Date.now() }
}

function readLogs(force: boolean) {
  if (scanning) return scanning
  if (!force && cached && Date.now() - cached.sampledAt < 30_000) return cached
  scanning = scanLogs(path.join(APP_CONFIG_HOME, 'logs'))
    .then(result => { cached = result; return result })
    .finally(() => { scanning = undefined })
  return scanning
}

export function getPerfSnapshot(force = false): Promise<DevPerfSnapshot> {
  // 手动刷新可跳过日志缓存，已有磁盘扫描仍共享。
  if (force) return collect(true)
  collecting ??= collect(false).finally(() => { collecting = undefined })
  return collecting
}

async function collect(force: boolean): Promise<DevPerfSnapshot> {
  const memory = process.memoryUsage()
  const projectPath = getCurrentProjectPath()
  const dbFile = projectPath ? path.join(getProjectDataDir(projectPath), PROJECT_DATABASE_FILE) : ''
  const [logs, size, walSize] = await Promise.all([
    readLogs(force), dbFile ? safeStat(dbFile) : 0, dbFile ? safeStat(dbFile + '-wal') : 0,
  ])

  let appMetrics: DevPerfSnapshot['app'] = []
  try {
    appMetrics = app.getAppMetrics().map((metric) => ({
      type: metric.type,
      pid: metric.pid,
      cpuPercent: metric.cpu?.percentCPUUsage ?? 0,
      memoryKB: metric.memory?.workingSetSize ?? 0,
    }))
  } catch {
    appMetrics = []
  }


  return {
    main: {
      pid: process.pid,
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      heapTotal: memory.heapTotal,
      external: memory.external,
      uptimeSec: process.uptime(),
      eventLoopDelayMs: sampleDelay(),
    },
    app: appMetrics,
    db: { projectPath, size, walSize },
    logs,
  }
}
