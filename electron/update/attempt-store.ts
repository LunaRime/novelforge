import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectUpdateSnapshot } from './project-snapshot'

const VERSION_RE = /^\d+\.\d+\.\d+(?:-(?:(?:alpha|beta)\.\d+|\d{8}))?$/
const DIGEST_RE = /^sha256:[a-fA-F0-9]{64}$/
const ATTEMPT_FILE = 'attempt.json'

export type UpdateAttemptPhase = 'launching' | 'launched' | 'launch-failed' | 'renderer-ready' | 'project-ready'

export interface UpdateAttempt {
  formatVersion: 1
  appId: 'com.novelforge.ide'
  platform: 'win32'
  arch: 'x64'
  packageKind: 'nsis'
  channel: 'stable' | 'beta'
  attemptId: string
  fromVersion: string
  targetVersion: string
  digest: string
  phase: UpdateAttemptPhase
  startedAt: string
  updatedAt: string
  projectSnapshot?: ProjectUpdateSnapshot
}

function isAttempt(value: unknown): value is UpdateAttempt {
  if (!value || typeof value !== 'object') return false
  const state = value as Partial<UpdateAttempt>
  return state.formatVersion === 1 && state.appId === 'com.novelforge.ide' &&
    state.platform === 'win32' && state.arch === 'x64' && state.packageKind === 'nsis' &&
    typeof state.attemptId === 'string' && /^[a-fA-F0-9-]{36}$/.test(state.attemptId) &&
    typeof state.fromVersion === 'string' && VERSION_RE.test(state.fromVersion) &&
    typeof state.targetVersion === 'string' && VERSION_RE.test(state.targetVersion) &&
    state.channel === (state.targetVersion.includes('-') ? 'beta' : 'stable') &&
    state.fromVersion !== state.targetVersion &&
    typeof state.digest === 'string' && DIGEST_RE.test(state.digest) &&
    (state.phase === 'launching' || state.phase === 'launched' ||
      state.phase === 'launch-failed' || state.phase === 'renderer-ready' || state.phase === 'project-ready') &&
    typeof state.startedAt === 'string' && Number.isFinite(Date.parse(state.startedAt)) &&
    typeof state.updatedAt === 'string' && Number.isFinite(Date.parse(state.updatedAt)) &&
    (state.projectSnapshot === undefined || isProjectSnapshot(state.projectSnapshot))
}

function isProjectSnapshot(value: unknown): value is ProjectUpdateSnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Partial<ProjectUpdateSnapshot>
  return snapshot.formatVersion === 1 && typeof snapshot.projectPath === 'string' &&
    snapshot.projectPath.length > 0 && snapshot.projectPath.length <= 4096 && !snapshot.projectPath.includes('\0') &&
    typeof snapshot.fileName === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.db$/.test(snapshot.fileName) &&
    Number.isSafeInteger(snapshot.bytes) && snapshot.bytes! > 0 &&
    typeof snapshot.sha256 === 'string' && /^[a-f0-9]{64}$/.test(snapshot.sha256) &&
    typeof snapshot.createdAt === 'string' && Number.isFinite(Date.parse(snapshot.createdAt))
}

async function writeAttempt(home: string, attempt: UpdateAttempt): Promise<void> {
  await mkdir(home, { recursive: true })
  const temporary = path.join(home, `attempt.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(attempt), { flag: 'wx' })
    await rename(temporary, path.join(home, ATTEMPT_FILE))
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

/** 损坏或旧格式回执不提供健康结论，安装器缓存仍由独立回执重新校验。 */
export async function readUpdateAttempt(home: string): Promise<UpdateAttempt | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(home, ATTEMPT_FILE), 'utf8'))
    return isAttempt(raw) ? raw : null
  } catch {
    return null
  }
}

/** 启动安装器前落盘；磁盘写失败必须阻止本次安装。 */
export async function beginUpdateAttempt(
  home: string, fromVersion: string, targetVersion: string, digest: string,
  projectSnapshot?: ProjectUpdateSnapshot,
): Promise<UpdateAttempt> {
  if (!VERSION_RE.test(fromVersion) || !VERSION_RE.test(targetVersion) ||
    fromVersion === targetVersion || !DIGEST_RE.test(digest) ||
    (projectSnapshot !== undefined && !isProjectSnapshot(projectSnapshot))) throw new Error('更新尝试身份无效')
  const now = new Date().toISOString()
  const attempt: UpdateAttempt = {
    formatVersion: 1, appId: 'com.novelforge.ide', platform: 'win32', arch: 'x64', packageKind: 'nsis',
    channel: targetVersion.includes('-') ? 'beta' : 'stable', attemptId: randomUUID(),
    fromVersion, targetVersion, digest, phase: 'launching', startedAt: now, updatedAt: now,
    ...(projectSnapshot && { projectSnapshot }),
  }
  await writeAttempt(home, attempt)
  return attempt
}

/** 一次安装尝试只能向前推进；旧回调不能覆盖新尝试或伪造健康回执。 */
export async function advanceUpdateAttempt(
  home: string, attemptId: string, phase: Exclude<UpdateAttemptPhase, 'launching'>,
): Promise<UpdateAttempt> {
  const current = await readUpdateAttempt(home)
  if (!current || current.attemptId !== attemptId) throw new Error('更新尝试已失效')
  const allowed = current.phase === 'launching'
    ? phase === 'launched' || phase === 'launch-failed' || phase === 'renderer-ready'
    : current.phase === 'launched' && phase === 'renderer-ready'
      || current.phase === 'renderer-ready' && phase === 'project-ready'
  if (!allowed) throw new Error('更新尝试状态不可回退')
  const next = { ...current, phase, updatedAt: new Date().toISOString() }
  await writeAttempt(home, next)
  return next
}
