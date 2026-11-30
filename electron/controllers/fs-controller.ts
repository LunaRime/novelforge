import { DEFAULT_LOCALE, t } from '../../src/shared/locale'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { isChatBranchSnapshot } from '../../src/core'
import { FileNode, WorkflowOutputTailOptions } from '../../src/shared/ipc-channels'
import { AGENT_RESULT_MAX_CHARS, AGENT_RESULT_URI_PREFIX, getAgentResultHash, isAgentResultConversationId, isAgentResultSourceHash, type AgentResultReference, type AgentResultWriteReceipt } from '../../src/shared/agent-result-reference'
import type { ConversationPilotFork, ConversationPilotRead, ConversationPilotWrite, ConversationPilotWriteResult } from '../../src/shared/conversation-pilot'
import type { ActiveExperienceView, ExperienceLearningView, ExperienceScope, ExperienceTaskKind } from '../../src/shared/experience-learning'
import { prepareLegacyArchive } from '../agent-context/archive-migration'
import { openConversationRepository, type ExperienceScan } from '../agent-context/conversation-repository'
import { parsePilotArchive } from '../agent-context/pilot-archive'
import { experienceDigest, isSafeExperiencePreference, projectExperience } from '../agent-context/experience-observer'
import { PendingPilotWrites } from '../agent-context/pending-pilot-write'
import { capturePilotProject, isCurrentPilotProject, PILOT_PROJECT_ID_FILE, pilotProjectIdentity } from '../agent-context/pilot-project'
import type { PilotLegacyToolResultReference } from '../agent-context/pilot-tool-references'
import { reconcileToolResult } from '../agent-context/tool-result-reconciliation'
import { projectConversationWorkset } from '../story-memory/conversation-worksets'
import { withEnabledStoryMemory } from '../story-memory/project'
import { applyExperienceArchive, applyExperienceProjection, experienceDestination, experienceSettings, extractExperience, scheduleExperience, withExperience,
  type ProjectExperienceScope } from '../story-memory/experience-learning'
import { NOVELFORGE_HOME } from '../utils/config-utils'
import { getCurrentProjectPath } from '../database'
import {
  assertPathAllowed,
  currentGrants,
  grantPath,
  hasGrantFor,
  revokeGrant,
  type PathIntent,
  type PathPolicy,
} from '../security/grants'
import { safeErrorMessage } from '../utils/error-utils'
import { scanTextWindow } from '../utils/read-text-window'
import { logger } from '../utils/logger'
import { WorkflowOutputFileStore } from '../utils/workflow-output-store'
import { guardedHandle } from '../security/ipc-guard'
import { assertProjectWriteHasNoLinks } from '../security/project-write-path'
import { assertFileProjectWritePath } from '../security/file-project-write-path'
import { captureFileMemorySource } from '../services/memory-source-file'

/**
 * 路径权限（L4 S8）——判定逻辑在 `electron/security/grants.ts`（纯模块，可离线单测）。
 *
 * 改造前这里是 `SANDBOX_ROOTS = [NOVELFORGE_HOME, os.homedir()]` + 黑名单，实质等于
 * **整个用户主目录可读写**，且授权可由渲染层自行登记（`fs:grant-external-file`）。现在：
 *   白名单 = NOVELFORGE_HOME ∪ 当前项目根 ∪ 会话内**由主进程签发**的授权
 *   + 意图分级（读/写/删分别判定）
 *   + 拒绝名单（纵深防御）
 * ⚠️ `legacyHomeDir` 在 S8 过渡期仍等于主目录（与改造前等价）；**S9 置空即完成收紧**。
 */

/** 外部文件读取限制（Agent 添加项目外文件专用通道）：
 * 用户通过系统对话框显式选择，信任用户意图，不套沙箱（可能在任何磁盘），
 * 以可读扩展名 + 大小上限做防御。
 * ⚠️ 安全边界（2026-08-07 修复）：仅放行「用户对话框显式选择过」的路径（grantedExternalFiles
 * 登记，见 fs:grant-external-file）或项目目录内文件；BLOCKED_PATHS 同样适用。
 * 此前 LLM 可传任意绝对路径（含 ~/.ssh/AppData 的 .json）无确认读取，注入 LLM 上下文。 */
const EXTERNAL_MAX_BYTES = 1_048_576 // 1MB
const INTERNAL_MAX_BYTES = 5 * 1_048_576 // 5MB（项目内读取上限）
const EXTERNAL_READABLE_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.csv', '.markdown'])
const AGENT_RESULT_DIR = path.join(NOVELFORGE_HOME, 'agent-results')
const AGENT_ARCHIVE_DIR = path.join(NOVELFORGE_HOME, 'agent-archive')
const AGENT_LEDGER_DIR = path.join(NOVELFORGE_HOME, 'agent-v2')
const pendingPilotWrites = new PendingPilotWrites(path.join(AGENT_LEDGER_DIR, 'pending'))
const ARCHIVE_ID = /^[A-Za-z0-9_-]+$/
let sessionLedger: ReturnType<typeof openConversationRepository> | undefined
const PENDING_PILOT_RESULT_LIMIT = 256
const pendingPilotResults = new Map<string, ReturnType<typeof capturePilotProject>>()

function isArchiveId(value: unknown): value is string {
  return typeof value === 'string' && ARCHIVE_ID.test(value)
}

function conversationLedger(create = false) {
  if (sessionLedger) return sessionLedger
  try {
    if (!fs.lstatSync(path.join(AGENT_LEDGER_DIR, 'sessions.db')).isFile()) throw new Error('无效的会话账本文件')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const directory = fs.lstatSync(AGENT_LEDGER_DIR, { throwIfNoEntry: false })
    if (directory && (!directory.isDirectory() || fs.readdirSync(AGENT_LEDGER_DIR).length > 0)) {
      throw new Error('会话账本数据库缺失')
    }
    // 默认使用旧档，只有显式激活可建立账本。
    if (!create) return undefined
  }
  sessionLedger = openConversationRepository(AGENT_LEDGER_DIR)
  return sessionLedger
}

function archivePath(id: string, originals = false): string {
  return path.join(AGENT_ARCHIVE_DIR, `${id}${originals ? '.originals' : ''}.json`)
}

function withConversationMutex<T>(id: string, task: () => Promise<T>): Promise<T> {
  // 旧盘可能不区分大小写，主档、分卷和激活须持有同一把锁。
  return withFileMutex(archivePath(id.toLowerCase()), task)
}

function isFrozenArchive(id: string): boolean {
  const repo = conversationLedger()
  return !!repo && (repo.isPilot(id) || repo.listPilots().some(pilot => pilot.id.toLowerCase() === id.toLowerCase()))
}

function readPilot(id: string): ConversationPilotRead {
  const state: ConversationPilotRead = conversationLedger()?.readPilot(id) ?? { status: 'legacy' }
  return state.status === 'legacy' && isFrozenArchive(id) ? { status: 'unavailable' } : state
}

function updatePilotWorkset(project: ReturnType<typeof capturePilotProject>,
  source: Parameters<typeof projectConversationWorkset>[1]['source'], readState: () => Parameters<typeof projectConversationWorkset>[1] | undefined) {
  const { projectId, conversationId } = source
  if (!project.root || !projectId || !isCurrentPilotProject(project)) return
  try {
    if (pilotProjectIdentity(project) !== projectId) return
    const ledger = conversationLedger()
    if (!ledger) return
    return withEnabledStoryMemory(project.root, projectId, memory => {
      const state = readState()
      return state && projectConversationWorkset(memory.worksets(), state,
        hash => Buffer.isBuffer(ledger.readPilotToolResult(conversationId, projectId, hash)), Date.now())
    }) ?? undefined
  } catch {
    // 正式的聊天保存回执不依赖派生工作集。下次读取可按已确认的视图补写。
    logger.warn('StoryMemory', '会话临时工作集暂未更新')
  }
}

function verifyLedgerToolResult(projectPath: string | null) {
  return (reference: AgentResultReference | PilotLegacyToolResultReference): Buffer | null => {
    const target = 'path' in reference ? reference.path : reference
    const result = reconcileToolResult(AGENT_RESULT_DIR, { projectPath, conversationId: reference.conversationId }, target)
    return result.status === 'verified' ? result.bytes : null
  }
}

function legacyArchiveExists(id: string): boolean {
  return [archivePath(id), archivePath(id, true)].some(file => !!fs.lstatSync(file, { throwIfNoEntry: false }))
}

async function readLegacyOriginals(id: string): Promise<string | null> {
  try { return await fsPromises.readFile(archivePath(id, true), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

type ExperienceDestination = NonNullable<ReturnType<typeof experienceDestination>>
const EMPTY_EXPERIENCE: ExperienceLearningView = { entries: [], completedTurns: 0, failedTurns: 0, pending: 0 }
const EXPERIENCE_ID = /^[0-9a-f]{64}$/

function sqliteExperienceScope(project: ReturnType<typeof capturePilotProject>, legacyRoot?: string, create?: boolean): ProjectExperienceScope | null {
  if (!project.root) return null
  const id = pilotProjectIdentity(project, legacyRoot, create)
  return id ? { id, root: project.root, current: () => isCurrentPilotProject(project) && pilotProjectIdentity(project) === id } : null
}

function experienceScopeFor(senderId: number, scope: ExperienceScope, fileToken?: string): ExperienceDestination | null {
  if (scope === 'profile') return experienceDestination(scope)
  if (scope !== 'project') return null
  if (fileToken !== undefined) {
    if (typeof fileToken !== 'string' || !fileToken || fileToken.length > 160) return null
    const source = captureFileMemorySource(senderId, fileToken, true)
    if (!source) return null
    const { projectId } = source.scope()
    return experienceDestination(scope, { id: projectId, root: source.projectPath, current: () => source.scope().projectId === projectId })
  }
  const project = capturePilotProject()
  return experienceDestination(scope, sqliteExperienceScope(project, project.root ?? undefined))
}

function deliverExperienceScan(repo: NonNullable<ReturnType<typeof conversationLedger>>,
  destination: ExperienceDestination, scan: ExperienceScan | null): void {
  if (!scan || (destination.scope === 'project' && destination.project.id !== scan.projectId)) return
  const state = repo.readPilot(scan.id, false)
  if (state.status === 'active' && (state.source.revision !== scan.revision || state.recovered)) return
  if (state.status !== 'active' && state.status !== 'deleted') return
  if (applyExperienceArchive(destination, scan.id, state.status === 'active' ? state.archive : null,
    state.status === 'active' ? state.originals : null, scan.projectId !== null)) {
    // 两端都按来源水位确认。记忆库提交后中断时，重放同一投影是幂等的。
    repo.acknowledgeExperience(destination.scope, scan)
  }
}

function deliverPilotExperience(project: ReturnType<typeof capturePilotProject>, id: string): void {
  try {
    const repo = conversationLedger()
    if (!repo) return
    const profile = experienceDestination('profile')!
    deliverExperienceScan(repo, profile, repo.readExperienceScan('profile', id))
    const local = experienceDestination('project', sqliteExperienceScope(project))
    if (local) deliverExperienceScan(repo, local, repo.readExperienceScan('project', id))
  } catch {
    logger.warn('StoryMemory', '会话经验暂未投递，下次读取时重试')
  }
}

async function deliverLegacyExperience(project: ReturnType<typeof capturePilotProject>, id: string, raw: string | null) {
  try {
    const profile = experienceDestination('profile')!
    if (raw === null) {
      const local = experienceDestination('project', sqliteExperienceScope(project))
      applyExperienceArchive(profile, id, null, null, false)
      if (local) applyExperienceArchive(local, id, null, null, true)
      return
    }
    if (!experienceSettings().localExperience) return
    const view = parsePilotArchive(id, raw)
    if (!view) return
    const boundPath = typeof view.data.projectPath === 'string' ? view.data.projectPath : undefined
    const originals = Array.isArray(view.data.compressed) && view.data.compressed.length > 0 ? await readLegacyOriginals(id) : null
    const now = Date.now()
    const views = projectExperience(id, raw, originals, { project: !!boundPath, atMs: now })
    if (!views) return
    const projected = views.project
    if (boundPath && projected) {
      // 没有实际学习记录的旧会话继续沿用旧落盘路径，避免顺带签发作品身份。
      const create = projected.signals.length + projected.completed + projected.failed > 0
      const local = experienceDestination('project', sqliteExperienceScope(project, boundPath, create))
      if (local) applyExperienceProjection(local, projected, now)
    }
    if (views.profile) applyExperienceProjection(profile, views.profile, now)
  } catch {
    // 旧文件保存与派生账本解耦。读档或列出会话可从当前原文重新投影。
    logger.warn('StoryMemory', '旧档经验暂未更新')
  }
}

async function reconcileExperience(destination: ExperienceDestination, activeOnly = false): Promise<number> {
  const repo = conversationLedger()
  const projectId = destination.scope === 'project' ? destination.project.id : undefined
  if (repo) {
    for (const scan of repo.pendingExperienceScans(destination.scope, projectId)) {
      try { deliverExperienceScan(repo, destination, scan) }
      catch { logger.warn('StoryMemory', '待处理经验暂未投递') }
    }
  }
  const settings = experienceSettings()
  const remembered = withExperience(destination, false, store => activeOnly
    ? [...new Set(store.list(Date.now(), settings.automaticExperienceActivation).entries
      .filter(entry => entry.status === 'active' && isSafeExperiencePreference(entry.action))
      .flatMap(entry => entry.evidenceRefs.map(reference => reference.sourceId)))]
    : store.sources()) ?? []
  const ids = new Set(remembered)
  if (!activeOnly && settings.localExperience) {
    const legacy = await fsPromises.readdir(AGENT_ARCHIVE_DIR, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    for (const entry of legacy) if (entry.isFile() && entry.name.endsWith('.json')) ids.add(entry.name.slice(0, -5))
  }
  const frozen = new Set((repo?.listPilots() ?? []).map(pilot => pilot.id.toLowerCase()))
  for (const id of ids) {
    if (!isArchiveId(id)) continue
    if (frozen.has(id.toLowerCase())) {
      if (repo) deliverExperienceScan(repo, destination, repo.readExperienceScan(destination.scope, id))
      continue
    }
    await withConversationMutex(id, async () => {
      if (conversationLedger()?.isPilot(id)) return
      const file = archivePath(id)
      const stat = await fsPromises.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (!stat?.isFile()) {
        applyExperienceArchive(destination, id, null, null, false)
        return
      }
      if (!settings.localExperience) return
      const raw = await fsPromises.readFile(file, 'utf8')
      const archive = parsePilotArchive(id, raw)
      if (!archive) return
      const bound = typeof archive.data.projectPath === 'string' && !!archive.data.projectPath
      if (destination.scope === 'project' && (!bound
        || sqliteExperienceScope(capturePilotProject(), String(archive.data.projectPath))?.id !== destination.project.id)) return
      const originals = Array.isArray(archive.data.compressed) && archive.data.compressed.length > 0 ? await readLegacyOriginals(id) : null
      applyExperienceArchive(destination, id, raw, originals, bound)
    }).catch(() => logger.warn('StoryMemory', '旧档经验源暂不可读'))
  }
  return repo?.pendingExperienceScans(destination.scope, projectId).length ?? 0
}

async function mutateLegacyArchive(id: string, originals: boolean, content?: string): Promise<{ success: boolean }> {
  if (!isArchiveId(id)) return { success: false }
  const project = capturePilotProject()
  try {
    return await withConversationMutex(id, async () => {
      if (isFrozenArchive(id)) return { success: false }
      const target = archivePath(id, originals)
      if (content === undefined) {
        // 旧档删除幂等；账本会话通过版本化操作记录逻辑删除。
        await fsPromises.rm(target, { force: true })
      } else {
        await fsPromises.mkdir(AGENT_ARCHIVE_DIR, { recursive: true })
        const temp = `${target}.${randomUUID()}.tmp`
        try {
          await fsPromises.writeFile(temp, content, { encoding: 'utf8', flag: 'wx' })
          await fsPromises.rename(temp, target)
        } finally {
          await fsPromises.rm(temp, { force: true })
        }
      }
      if (!originals) await deliverLegacyExperience(project, id, content ?? null)
      return { success: true }
    })
  } catch {
    return { success: false }
  }
}

/** 作品路径只取主进程状态，模型提供的引用不包含作品或会话选择。 */
function agentResultProject(): string | null {
  const project = getCurrentProjectPath()
  return project ? path.resolve(project) : null
}

function agentResultReceiptPath(project: string | null, conversationId: string, sourceHash: string): string {
  const scope = createHash('sha256').update(JSON.stringify([project, conversationId])).digest('hex')
  return path.join(AGENT_RESULT_DIR, 'references', scope, `${sourceHash}.ref`)
}

function rememberPendingPilotResult(receipt: string, scope: ReturnType<typeof capturePilotProject>): void {
  // 仅保留近期由本进程签发的未对账结果；重启后只从账本回读。
  pendingPilotResults.delete(receipt)
  pendingPilotResults.set(receipt, scope)
  if (pendingPilotResults.size > PENDING_PILOT_RESULT_LIMIT) {
    const oldest = pendingPilotResults.keys().next().value
    if (oldest !== undefined) pendingPilotResults.delete(oldest)
  }
}

function canAccessPilotToolScope(scope: ReturnType<typeof capturePilotProject>, projectId: string | null): boolean {
  return isCurrentPilotProject(scope)
    && (projectId === null ? scope.root === null : pilotProjectIdentity(scope) === projectId)
}

async function recordAgentResultReference(project: string | null, conversationId: string, sourceHash: string): Promise<void> {
  const receipt = agentResultReceiptPath(project, conversationId, sourceHash)
  await fsPromises.mkdir(path.dirname(receipt), { recursive: true })
  // 空标记只表示此范围已持有该 SHA-256，通过排他创建幂等登记。
  try {
    await fsPromises.writeFile(receipt, '', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const stat = await fsPromises.lstat(receipt)
    if (!stat.isFile() || stat.size !== 0) throw new Error(t('error.agentResultUnavailable'))
  }
}

/** 只识别已按新格式保存的结果；旧引用仍按原授权路径回读。 */
function managedAgentResultHash(filePath: string): string | undefined {
  if (path.dirname(filePath) !== AGENT_RESULT_DIR || path.extname(filePath) !== '.txt') return
  const hash = path.basename(filePath, '.txt')
  return isAgentResultSourceHash(hash) ? hash : undefined
}

async function readVerifiedAgentResult(filePath: string, hash: string): Promise<Buffer | null> {
  const stat = await fsPromises.lstat(filePath)
  // UTF-8 每个 UTF-16 代码单元最多占三字节；先验证文件类型和读取上限。
  if (!stat.isFile() || stat.size > AGENT_RESULT_MAX_CHARS * 3) return null
  const bytes = await fsPromises.readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex') === hash ? bytes : null
}

// ===== C1 窗口读（read_file offset/limit 流式化）： =====
// - 无 offset/limit → 既有全量读路径（大小上限 = 安全网，行为兼容）；
// - 带 offset/limit → 主进程按 [offset, offset+limit) 读窗口：≤ 上限文件整读切片（精确 totalChars），
//   > 上限文件流式扫描（scanTextWindow：只累计窗口内内容，窗口外仅计数，读 100GB 文件首窗口不爆 RSS）
const WINDOW_LIMIT_MAX = 1_000_000 // 窗口内容长度上限（字符）——防 LLM 请求荒谬 limit 引发超长扫描

interface ReadWindowSpec {
  windowed: boolean
  offset: number
  limit: number
}

/** 清洗渲染层可选窗口参数（与 read_file 工具 parse 语义对齐：offset<0→0；limit<1→非窗口） */
function parseReadWindow(options: unknown): ReadWindowSpec {
  if (!options || typeof options !== 'object') return { windowed: false, offset: 0, limit: 0 }
  const o = options as { offset?: unknown; limit?: unknown }
  const offset =
    typeof o.offset === 'number' && Number.isFinite(o.offset) && o.offset >= 0 ? Math.floor(o.offset) : 0
  const rawLimit = typeof o.limit === 'number' && Number.isFinite(o.limit) ? Math.floor(o.limit) : 0
  if (rawLimit < 1) return { windowed: false, offset: 0, limit: 0 }
  return { windowed: true, offset, limit: Math.min(rawLimit, WINDOW_LIMIT_MAX) }
}

/** 窗口读快路径（文件 ≤ 全量上限）：整读 + 内存切片，totalChars 精确 */
function windowFromFullText(
  fullText: string,
  spec: ReadWindowSpec,
): { content: string; totalChars: number; beyond: boolean } {
  const total = fullText.length
  if (spec.offset >= total) return { content: '', totalChars: total, beyond: true }
  return {
    content: fullText.slice(spec.offset, spec.offset + spec.limit),
    totalChars: total,
    beyond: false,
  }
}

/** 超大文件窗口读（size > 全量上限）：流式扫描 + 元数据回填 */
async function windowFromHugeFile(
  filePath: string,
  spec: ReadWindowSpec,
  statSize: number,
): Promise<{ content: string; totalChars?: number; beyond?: boolean }> {
  // 字符数 ≤ 字节数（UTF-8 每字符 ≥ 1 字节）：offset 字符 ≥ 字节数 ⇒ 必越界，免扫描
  if (spec.offset >= statSize) return { content: '', beyond: true }
  const scanned = await scanTextWindow(filePath, spec.offset, spec.limit)
  const res: { content: string; totalChars?: number; beyond?: boolean } = { content: scanned.content }
  const total = scanned.eof ? scanned.totalChars : undefined
  if (total !== undefined) {
    res.totalChars = total
    if (spec.offset >= total) res.beyond = true
  }
  return res
}

/**
 * 工作流任务输出文件仓库（M2，CC §三.4 双轨补充通道）：
 * `{NOVELFORGE_HOME}/workflow-output/<runId>/<stepIndex>.txt`——纯 fs 单测见 utils 测试。
 * 崩溃残留兜底清理窗口：7 天（超龄 run 目录启动时 sweep；保留窗口内文件供恢复续读）
 */
const WORKFLOW_OUTPUT_DIR = path.join(NOVELFORGE_HOME, 'workflow-output')
const WORKFLOW_OUTPUT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const workflowOutputStore = new WorkflowOutputFileStore(WORKFLOW_OUTPUT_DIR)

/** 禁止访问的敏感目录（纵深防御第二道；边界由白名单承担）——S8 补齐了评审点名缺失的项 */
const BLOCKED_PATHS = [
  AGENT_LEDGER_DIR,
  path.join(os.homedir(), '.ssh'),
  path.join(os.homedir(), '.gnupg'),
  path.join(os.homedir(), '.aws'),
  path.join(os.homedir(), '.docker'),
  path.join(os.homedir(), '.kube'),
  path.join(os.homedir(), '.npmrc'),
  path.join(os.homedir(), '.git-credentials'),
  path.join(os.homedir(), '.config'),
  path.join(os.homedir(), '.local'),
  path.join(os.homedir(), '.vscode'),
  path.join(os.homedir(), 'AppData', 'Roaming'),
  path.join(os.homedir(), 'AppData', 'Local'),
  path.join(os.homedir(), 'AppData', 'LocalLow'),
  process.env.WINDIR || 'C:\\Windows',
  process.env.SYSTEMROOT || 'C:\\Windows',
  '/etc', '/sys', '/proc', '/dev',
]

/**
 * 组装当前策略。**每次调用现取**：项目根会随打开/关闭项目变化，授权集是会话级可变的。
 */
function currentPathPolicy(): PathPolicy {
  return {
    velaHome: NOVELFORGE_HOME,
    projectRoot: getCurrentProjectPath(),
    granted: currentGrants(),
    blockedPaths: [...BLOCKED_PATHS, AGENT_RESULT_DIR],
    // ⚠️ S9（本行即「移除主目录根」的**单点开关**）：
    //   改造前 `SANDBOX_ROOTS = [NOVELFORGE_HOME, os.homedir()]` —— 整个用户主目录可读写。
    //   现在起边界 = NOVELFORGE_HOME ∪ 当前项目根 ∪ 主进程对话框签发的授权，其余默认拒绝。
    //   回滚方式：把本行改回 `os.homedir()` 即恢复 S8 的过渡态（行为与改造前等价）。
    //   注意：项目根是 `getCurrentProjectPath()`，与盘符无关 —— 因此「主目录之外的
    //   项目」（如 D:\…）反而因此**修好了**（改造前它连文件树都读不出来）。
    legacyHomeDir: null,
  }
}

function pathContains(root: string, candidate: string): boolean {
  const relative = path.relative(root.toLowerCase(), candidate.toLowerCase())
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

/**
 * 登记用户通过系统对话框确认的目录（会话级授权）。
 * **只应由主进程的对话框处理器调用**——渲染层没有登记入口（这正是改造前缺口 A）。
 */
export function grantDirectory(dirPath: string): void {
  grantPath(dirPath, ['read', 'write', 'delete'])
}

/** 登记单个文件（对话框选中的外部文件） */
export function grantExternalFile(absPath: string): void {
  grantPath(absPath, ['read'])
}

/** 注销授权（测试/撤销用） */
export function revokeGrantedPath(absPath: string): void {
  revokeGrant(absPath)
}

/**
 * 校验路径在指定意图下是否允许，返回解析后的绝对路径。
 * @throws 越界 → error.fsAccessDenied；命中拒绝名单/凭据文件 → error.fsAccessProtected
 */
function validateSandbox(filePath: string, intent: PathIntent = 'read'): string {
  const safePath = assertPathAllowed(filePath, intent, currentPathPolicy())
  // 会话源文件只通过专用 IPC 更新；递归删除的父目录也不能移除账本和冻结归档。
  if ((intent !== 'read' && (pathContains(AGENT_ARCHIVE_DIR, safePath)
    || path.basename(safePath).toLowerCase() === PILOT_PROJECT_ID_FILE))
    || (intent === 'delete' && [AGENT_ARCHIVE_DIR, AGENT_LEDGER_DIR, AGENT_RESULT_DIR].some(root => pathContains(safePath, root)))) {
    throw new Error(t('error.fsAccessProtected').replace('{path}', () => filePath))
  }
  if (intent === 'write') assertProjectWriteHasNoLinks(safePath, getCurrentProjectPath())
  if (intent !== 'read') assertFileProjectWritePath(safePath, intent)
  return safePath
}

/**
 * 供**其它 controller** 复用的路径断言（同一套策略，避免各写一份白名单）。
 * 用于那些自己直接碰盘、不走 `fs:` 通道的通道 —— 评审点名的两个 blocker 属此类：
 * `project:delete-folder`（可递归删任意目录）与 `export:export-chapters`（可写任意路径）。
 */
export function assertPathAllowedForIpc(filePath: string, intent: PathIntent): string {
  return validateSandbox(filePath, intent)
}

// 全局文件操作锁（按文件绝对路径分配 Mutex 队列）
const fileMutexMap = new Map<string, Promise<void>>()

/** 互斥锁执行器：确保同一文件的读写完全串行排队 */
async function withFileMutex<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  // Normalize path across OS
  const normalPath = path.resolve(filePath)
  const previousTask = fileMutexMap.get(normalPath) || Promise.resolve()
  
  const currentTask = (async () => {
    try {
      await previousTask
    } catch { /* 前置任务错误不影响后续任务启动 */ }
    return task()
  })()

  // 缓存 stored promise 引用，供 finally 比较用
  const stored = currentTask.then(() => {}).catch(() => {})
  fileMutexMap.set(normalPath, stored)
  
  try {
    return await currentTask
  } finally {
    // 垃圾回收防御：如果当前任务是最后在等待的，则移除记录
    if (fileMutexMap.get(normalPath) === stored) {
      fileMutexMap.delete(normalPath)
    }
  }
}

export function registerFSController() {
  // 安全的异步读取
  guardedHandle('fs:read-file', async (_event, filePath: string, options?: unknown) => {
    try {
      const safePath = validateSandbox(filePath, 'read')
      return await withFileMutex(filePath, async () => {
        const spec = parseReadWindow(options)
        // 项目内读取也加大小上限（P3 修复）：50MB 文本全量跨 IPC 再被截断到 800 token，
        // 内存与 IPC 成本浪费且可能撞工具超时竞态。上限仅约束「无 offset/limit 的全量读」；
        // 窗口读（C1）不受上限约束但只返回窗口内内容（超大文件流式扫描）
        const stat = await fsPromises.stat(safePath)
        if (!spec.windowed) {
          if (stat.size > INTERNAL_MAX_BYTES) {
            return { success: false, content: '', error: t('error.fileTooLarge').replace('{limit}', String(Math.round(INTERNAL_MAX_BYTES / 1024 / 1024))) }
          }
          const content = await fsPromises.readFile(safePath, 'utf-8')
          return { success: true, content }
        }
        // 窗口读：≤ 上限快路径（精确 totalChars，行为与旧渲染层切片一致）；> 上限流式扫描
        if (stat.size <= INTERNAL_MAX_BYTES) {
          const full = await fsPromises.readFile(safePath, 'utf-8')
          const w = windowFromFullText(full, spec)
          return { success: true, content: w.content, totalChars: w.totalChars, beyond: w.beyond }
        }
        const w = await windowFromHugeFile(safePath, spec, stat.size)
        return { success: true, content: w.content, ...(w.totalChars !== undefined ? { totalChars: w.totalChars } : {}), ...(w.beyond ? { beyond: true } : {}) }
      })
    } catch (error) {
      return { success: false, content: '', error: safeErrorMessage(error) }
    }
  })

  // 项目外文件只读（Agent "添加外部文件"）：不走沙箱（用户显式选择，任意磁盘），
  // 扩展名白名单 + 1MB 大小限制 + 只读（无写通道）
  // ⚠️ 安全边界：仅放行「用户对话框显式选择过」的路径（fs:grant-external-file 登记）或项目目录内文件；
  //    BLOCKED_PATHS（.ssh/.aws/AppData/Windows 等）同样适用——此前 LLM 可传任意绝对路径无确认读取
  guardedHandle('fs:read-external-file', async (_event, filePath: string, options?: unknown) => {
    try {
      const resolved = path.resolve(filePath)

      // 1. 授权检查（L4 S8）：只放行**精确登记**过读授权的路径 —— 授权只能由主进程的
      //    对话框处理器签发（grantExternalFile）。改造前这里是渲染层可自行上报的
      //    `fs:grant-external-file`，等于自己给自己发通行证（该通道已删除）。
      //    刻意不用「在白名单内即可」：过渡期主目录根仍在白名单里，那样会形同虚设。
      if (!hasGrantFor(resolved, 'read')) {
        return {
          success: false,
          content: '',
          error: t('error.externalFileNotAuthorized').replace('{path}', filePath),
        }
      }

      // 2. BLOCKED_PATHS 敏感目录检查（与沙箱通道一致——此前外部通道完全绕过）
      const isBlocked = BLOCKED_PATHS.some(blocked => {
        const normalized = path.resolve(blocked)
        return resolved.startsWith(normalized + path.sep) || resolved === normalized
      })
      if (isBlocked) {
        return { success: false, content: '', error: t('error.fsAccessProtected').replace('{path}', filePath) }
      }

      const ext = path.extname(filePath).toLowerCase()
      if (!EXTERNAL_READABLE_EXTS.has(ext)) {
        return { success: false, content: '', error: `不支持的文件类型「${ext}」（仅支持文本文件）` }
      }
      const spec = parseReadWindow(options)
      const resultHash = managedAgentResultHash(resolved)
      if (resultHash) {
        const verified = await readVerifiedAgentResult(resolved, resultHash)
        if (!verified) return { success: false, content: '', error: t('error.agentResultIntegrity') }
        if (spec.windowed) return { success: true, ...windowFromFullText(verified.toString('utf8'), spec) }
        if (verified.byteLength > EXTERNAL_MAX_BYTES) {
          return { success: false, content: '', error: `文件过大（超过 ${Math.round(EXTERNAL_MAX_BYTES / 1024)}KB），拒绝读取` }
        }
        return { success: true, content: verified.toString('utf8') }
      }
      const stat = await fsPromises.stat(filePath)
      if (!stat.isFile()) {
        return { success: false, content: '', error: '目标不是文件' }
      }
      if (!spec.windowed) {
        if (stat.size > EXTERNAL_MAX_BYTES) {
          return { success: false, content: '', error: `文件过大（超过 ${Math.round(EXTERNAL_MAX_BYTES / 1024)}KB），拒绝读取` }
        }
        const content = await fsPromises.readFile(filePath, 'utf-8')
        return { success: true, content }
      }
      // C1 窗口读：授权/扩展名/类型检查不变；1MB 上限仅约束全量读，窗口读流式切片
      if (stat.size <= EXTERNAL_MAX_BYTES) {
        const full = await fsPromises.readFile(filePath, 'utf-8')
        const w = windowFromFullText(full, spec)
        return { success: true, content: w.content, totalChars: w.totalChars, beyond: w.beyond }
      }
      const w = await windowFromHugeFile(filePath, spec, stat.size)
      return { success: true, content: w.content, ...(w.totalChars !== undefined ? { totalChars: w.totalChars } : {}), ...(w.beyond ? { beyond: true } : {}) }
    } catch (error) {
      return { success: false, content: '', error: safeErrorMessage(error) }
    }
  })

  // 二进制写入（PNG 截图导出）。持锁后重新检查目标，避免等待期间路径归属发生变化。
  guardedHandle('fs:write-buffer', async (_event, filePath: string, content: Uint8Array) => {
    try {
      const safePath = validateSandbox(filePath, 'write')
      return await withFileMutex(filePath, async () => {
        validateSandbox(safePath, 'write')
        await fsPromises.mkdir(path.dirname(safePath), { recursive: true })
        assertProjectWriteHasNoLinks(safePath, getCurrentProjectPath())
        const tempPath = `${safePath}.${Date.now()}.tmp`
        try {
          await fsPromises.writeFile(tempPath, Buffer.from(content))
          validateSandbox(safePath, 'write')
          await fsPromises.rename(tempPath, safePath)
        } finally { await fsPromises.unlink(tempPath).catch(() => {}) }
        return { success: true }
      })
    } catch (error) {
      return { success: false, error: safeErrorMessage(error) }
    }
  })

  // 普通文件走临时文件替换；文件项目正文由专用编辑器提交。
  guardedHandle('fs:write-file', async (_event, filePath: string, content: string) => {
    try {
      const safePath = validateSandbox(filePath, 'write')
      return await withFileMutex(filePath, async () => {
        validateSandbox(safePath, 'write')
        await fsPromises.mkdir(path.dirname(safePath), { recursive: true })
        assertProjectWriteHasNoLinks(safePath, getCurrentProjectPath())
        // 完整写入临时文件后才替换目标。
        const tempPath = `${safePath}.${Date.now()}.tmp`
        try {
          await fsPromises.writeFile(tempPath, content, 'utf-8')
          validateSandbox(safePath, 'write')
          await fsPromises.rename(tempPath, safePath)
        } finally { await fsPromises.unlink(tempPath).catch(() => {}) }
        return { success: true }
      })
    } catch (error) {
      return { success: false, error: safeErrorMessage(error) }
    }
  })

  guardedHandle('fs:list-dir', async (_event, dirPath: string): Promise<FileNode[]> => {
    try {
      return readDirRecursive(validateSandbox(dirPath, 'read'))
    } catch {
      return []
    }
  })

  guardedHandle('fs:mkdir', async (_event, dirPath: string) => {
    try {
      const safePath = validateSandbox(dirPath, 'write')
      fs.mkdirSync(safePath, { recursive: true })
      return { success: true }
    } catch (error) {
      return { success: false, error: safeErrorMessage(error) }
    }
  })

  guardedHandle('fs:check-exists', async (_event, filePath: string) => {
    try {
      return fs.existsSync(validateSandbox(filePath, 'read'))
    } catch {
      return false
    }
  })

  guardedHandle('fs:delete-file', async (_event, filePath: string) => {
    try {
      const safePath = validateSandbox(filePath, 'delete')
      await fsPromises.unlink(safePath)
      return { success: true }
    } catch (error) {
      // 文件不存在视为成功（幂等删除）
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { success: true }
      return { success: false, error: safeErrorMessage(error) }
    }
  })

  guardedHandle('fs:read-json', async (_event, filePath: string) => {
    try {
      const safePath = validateSandbox(filePath, 'read')
      return await withFileMutex(filePath, async () => {
        const content = await fsPromises.readFile(safePath, 'utf-8')
        return { success: true, data: JSON.parse(content) }
      })
    } catch (error) {
      return { success: false, data: null, error: safeErrorMessage(error) }
    }
  })

  guardedHandle('fs:write-json', async (_event, filePath: string, data: unknown) => {
    try {
      const safePath = validateSandbox(filePath, 'write')
      return await withFileMutex(filePath, async () => {
        validateSandbox(safePath, 'write')
        await fsPromises.mkdir(path.dirname(safePath), { recursive: true })
        assertProjectWriteHasNoLinks(safePath, getCurrentProjectPath())
        const tempPath = `${safePath}.${Date.now()}.tmp`
        try {
          await fsPromises.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf-8')
          validateSandbox(safePath, 'write')
          await fsPromises.rename(tempPath, safePath)
        } finally { await fsPromises.unlink(tempPath).catch(() => {}) }
        return { success: true }
      })
    } catch (error) {
      return { success: false, error: safeErrorMessage(error) }
    }
  })

  // 会话主档和原文分卷由主进程定位。激活后，旧 IPC 仅提供账本的兼容视图。
  guardedHandle('fs:agent-archive-list', async (): Promise<{ id: string; title: string; updatedAt: number; ledger?: boolean }[]> => {
    try {
      await fsPromises.mkdir(AGENT_ARCHIVE_DIR, { recursive: true })
      const entries = await fsPromises.readdir(AGENT_ARCHIVE_DIR, { withFileTypes: true })
      const legacy: { id: string; title: string; updatedAt: number }[] = []
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        const id = entry.name.slice(0, -5)
        if (!isArchiveId(id)) continue
        try {
          const raw = await fsPromises.readFile(archivePath(id), 'utf-8')
          const data = JSON.parse(raw) as { title?: string; updatedAt?: number }
          legacy.push({ id, title: data.title ?? id, updatedAt: data.updatedAt ?? 0 })
        } catch {
          // 跳过不可读或损坏的旧档，继续列出其他会话。
        }
      }
      // 最后查询账本，避免目录读取期间已激活或删除的会话混入旧档列表。
      const pilots = conversationLedger()?.listPilots() ?? []
      const recorded = new Set(pilots.map(({ id }) => id.toLowerCase()))
      return [
        ...legacy.filter(({ id }) => !recorded.has(id.toLowerCase())),
        ...pilots.flatMap(({ id, title, updatedAt, deleted }) => deleted ? [] : [{ id, title, updatedAt, ledger: true }]),
      ].sort((a, b) => b.updatedAt - a.updatedAt)
    } catch {
      return []
    }
  })

  guardedHandle('experience:list', async ({ sender }, scope: ExperienceScope, fileToken?: string): Promise<ExperienceLearningView | null> => {
    try {
      const destination = experienceScopeFor(sender.id, scope, fileToken)
      if (!destination) return null
      const pending = await reconcileExperience(destination)
      scheduleExperience(destination)
      const settings = experienceSettings()
      const view = withExperience(destination, false, store => store.list(Date.now(), settings.localExperience && settings.automaticExperienceActivation))
      return { ...(view ?? EMPTY_EXPERIENCE), pending, entries: (view?.entries ?? []).map(entry => ({
        ...entry, canExtract: settings.localExperience && settings.paidExperience && entry.canExtract === true,
      })) }
    } catch { return null }
  })

  guardedHandle('experience:decide', async ({ sender }, scope: ExperienceScope, id: string, decision: 'activate' | 'revoke', fileToken?: string) => {
    if (typeof id !== 'string' || !EXPERIENCE_ID.test(id) || (decision !== 'activate' && decision !== 'revoke')) return false
    try {
      const destination = experienceScopeFor(sender.id, scope, fileToken)
      if (!destination) return false
      if (decision === 'activate') await reconcileExperience(destination)
      return withExperience(destination, false, store => store.decide(id, decision, Date.now())) === true
    } catch { return false }
  })

  guardedHandle('experience:extract', async ({ sender }, scope: ExperienceScope, id: string, modelId: string, fileToken?: string) => {
    if (typeof id !== 'string' || !EXPERIENCE_ID.test(id)) return false
    const settings = experienceSettings()
    if (!settings.localExperience || !settings.paidExperience) return false
    try {
      const destination = experienceScopeFor(sender.id, scope, fileToken)
      if (!destination) return false
      await reconcileExperience(destination)
      return await extractExperience(destination, id, modelId)
    } catch { return false }
  })

  guardedHandle('experience:active', async ({ sender }, task: ExperienceTaskKind, expectedProjectPath: string | null,
    fileToken?: string): Promise<ActiveExperienceView | null> => {
    if ((task !== 'writing' && task !== 'revision') || !experienceSettings().localExperience) return null
    try {
      // 调用者只声明正在写哪部作品。真实作用域来自此刻主进程连接或文件编辑会话。
      const local = experienceScopeFor(sender.id, 'project', fileToken)
      if (fileToken !== undefined) {
        if (!local) return null
      } else if (expectedProjectPath === null ? local !== null : typeof expectedProjectPath !== 'string' || local?.scope !== 'project'
        || !path.isAbsolute(expectedProjectPath) || path.relative(local.project.root, expectedProjectPath) !== '') return null
      const profile = experienceDestination('profile')!
      if (local) await reconcileExperience(local, true)
      await reconcileExperience(profile, true)
      const settings = experienceSettings()
      if (!settings.localExperience || (local?.scope === 'project' && !local.project.current())) return null
      const collect = (destination: ExperienceDestination) => withExperience(destination, false, store =>
        store.list(Date.now(), settings.automaticExperienceActivation).entries.filter(entry => entry.status === 'active'
          && entry.applicableTaskKinds.includes(task) && isSafeExperiencePreference(entry.action))) ?? []
      const active = [...(local ? collect(local) : []), ...collect(profile)]
      const preferences = [...new Set(active.map(entry => entry.action))].slice(0, 8)
      return { preferences, revision: experienceDigest([task, preferences, active.map(entry => [entry.id, entry.evidenceRefs])]) }
    } catch { return null }
  })

  guardedHandle('fs:agent-archive-read', async (_e, id: string): Promise<string | null> => {
    if (!isArchiveId(id)) return null
    try {
      return await withConversationMutex(id, async () => {
        const state = readPilot(id)
        if (state.status === 'active') return state.archive
        if (state.status !== 'legacy') return null
        const raw = await fsPromises.readFile(archivePath(id), 'utf8')
        await deliverLegacyExperience(capturePilotProject(), id, raw)
        return raw
      })
    } catch {
      return null
    }
  })

  guardedHandle('fs:agent-archive-write', async (_e, id: string, content: string) =>
    typeof content === 'string' ? mutateLegacyArchive(id, false, content) : { success: false })
  guardedHandle('fs:agent-archive-delete', async (_e, id: string) => mutateLegacyArchive(id, false))

  guardedHandle('fs:agent-archive-original-read', async (_e, id: string): Promise<{ success: boolean; content?: string | null }> => {
    if (!isArchiveId(id)) return { success: false }
    try {
      return await withConversationMutex(id, async () => {
        const state = readPilot(id)
        if (state.status === 'unavailable') return { success: false }
        const content = state.status === 'active' ? state.originals
          : state.status === 'legacy' ? await readLegacyOriginals(id) : null
        return { success: true, content }
      })
    } catch {
      return { success: false }
    }
  })

  guardedHandle('fs:agent-archive-original-write', async (_e, id: string, content: string) =>
    typeof content === 'string' ? mutateLegacyArchive(id, true, content) : { success: false })
  guardedHandle('fs:agent-archive-original-delete', async (_e, id: string) => mutateLegacyArchive(id, true))

  guardedHandle('fs:agent-ledger-read', async (_e, id: string): Promise<ConversationPilotRead> => {
    if (!isArchiveId(id)) return { status: 'unavailable' }
    try {
      const project = capturePilotProject()
      return await withConversationMutex(id, async () => {
        const state = readPilot(id)
        if (state.status !== 'active' || !isCurrentPilotProject(project)
          || (state.source.projectId !== null && pilotProjectIdentity(project) !== state.source.projectId)) return state
        deliverPilotExperience(project, id)
        const pendingWrite = pendingPilotWrites.read(state.source)
        const workset = updatePilotWorkset(project, state.source, () => state)
        return { ...state, ...(pendingWrite && { pendingWrite }), ...(workset && { workset }) }
      })
    } catch {
      return { status: 'unavailable' }
    }
  })

  guardedHandle('fs:agent-ledger-activate', async (_e, id: string, expectedArchive?: string): Promise<ConversationPilotRead> => {
    if (!isArchiveId(id) || (expectedArchive !== undefined && typeof expectedArchive !== 'string')) return { status: 'unavailable' }
    const project = capturePilotProject()
    try {
      return await withConversationMutex(id, async (): Promise<ConversationPilotRead> => {
        const existing = readPilot(id)
        if (existing.status === 'active' && expectedArchive !== undefined && isCurrentPilotProject(project)
          && (existing.source.projectId === null || pilotProjectIdentity(project) === existing.source.projectId)
          && conversationLedger()?.matchesPilotActivationSource(existing.source, expectedArchive)) {
          // 重放激活回执只确认尚未推进的源，仍使用冻结旧档核对发送方看到的内容。
          return { ...existing, activated: true }
        }
        if (existing.status !== 'legacy') return existing
        const [archive, originals] = await Promise.all([
          fsPromises.readFile(archivePath(id), 'utf8'), readLegacyOriginals(id),
        ])
        // 接收窗口刚确认的旧档时，另一个窗口的变更必须先由用户重新加载。
        if (!isCurrentPilotProject(project) || (expectedArchive !== undefined && archive !== expectedArchive)) {
          return { status: 'unavailable' }
        }
        const repo = conversationLedger(true)!
        const previous = repo.readLegacyImport(id)
        const prepared = prepareLegacyArchive(repo, {
          directory: AGENT_ARCHIVE_DIR, id,
          // 已登记的未绑定影子数据沿用原归属，避免按当前作品猜测补绑。
          resolveProject: archivedPath => previous?.projectId === null ? null : pilotProjectIdentity(project, archivedPath),
        })
        if (prepared.status !== 'ready') return { status: 'unavailable' }
        const toolScope = prepared.manifest.projectId === null ? null : project.root
        const state = repo.activatePreparedPilot(prepared, archive, originals, verifyLedgerToolResult(toolScope))
        if (state.status === 'active') deliverPilotExperience(project, id)
        return state
      })
    } catch {
      return { status: 'unavailable' }
    }
  })

  guardedHandle('fs:agent-ledger-write', async (_e, request: ConversationPilotWrite): Promise<ConversationPilotWriteResult> => {
    const source = request?.source
    if (!source || !isChatBranchSnapshot(source) || !isArchiveId(source.conversationId)) return { status: 'invalid' }
    const project = capturePilotProject()
    try {
      return await withConversationMutex(source.conversationId, async (): Promise<ConversationPilotWriteResult> => {
        if (!isCurrentPilotProject(project) || (source.projectId !== null && pilotProjectIdentity(project) !== source.projectId)) {
          return { status: 'conflict' }
        }
        const toolScope = source.projectId === null ? null : project.root
        const unavailable = (): ConversationPilotWriteResult => {
          if (fs.existsSync(path.join(AGENT_LEDGER_DIR, 'sessions.db'))) {
            try { pendingPilotWrites.keep(request) }
            catch { logger.warn('AgentLedger', '待重试会话写入暂未能落盘') }
          }
          return { status: 'unavailable' }
        }
        let result: ConversationPilotWriteResult
        try { result = conversationLedger()?.writePilot(request, verifyLedgerToolResult(toolScope)) ?? { status: 'unavailable' } }
        catch { return unavailable() }
        if (result.status === 'unavailable') return unavailable()
        if (result.status === 'saved') {
          // 清理失败时仍交付已提交回执，重启后可用同一操作 ID 对账。
          try { pendingPilotWrites.clear(request) } catch { logger.warn('AgentLedger', '已提交的待重试记录未能清理') }
          deliverPilotExperience(project, source.conversationId)
          updatePilotWorkset(project, result.source, () => {
            // 保存回执可能是重放。只投影账本真正可见的同一水位，忽略请求携带的未核验视图。
            const current = readPilot(source.conversationId)
            if (current.status === 'active' && current.source.revision === result.source.revision) return current
            if (current.status === 'deleted' && request.archive === null) return { source: result.source, archive: null }
          })
        }
        return result
      })
    } catch {
      return { status: 'unavailable' }
    }
  })

  guardedHandle('fs:agent-ledger-fork', async (_e, request: ConversationPilotFork): Promise<ConversationPilotRead> => {
    const source = request?.source
    if (!source || !isChatBranchSnapshot(source) || !isArchiveId(source.conversationId) || !isArchiveId(request.childId)) {
      return { status: 'unavailable' }
    }
    const project = capturePilotProject()
    const [first, second] = [source.conversationId, request.childId].map(id => id.toLowerCase()).sort()
    if (first === second) return { status: 'unavailable' }
    try {
      // 固定获取两把锁的次序，防止分叉与目标旧档写入竞争。
      return await withConversationMutex(first, () => withConversationMutex(second, async (): Promise<ConversationPilotRead> => {
        if (!isCurrentPilotProject(project) || (source.projectId !== null && pilotProjectIdentity(project) !== source.projectId)) {
          return { status: 'unavailable' }
        }
        const repo = conversationLedger()
        if (!repo || (!repo.isPilot(request.childId) && (isFrozenArchive(request.childId) || legacyArchiveExists(request.childId)))) {
          return { status: 'unavailable' }
        }
        return repo.forkPilot(request)
      }))
    } catch {
      return { status: 'unavailable' }
    }
  })

  guardedHandle('fs:agent-ledger-export', async (_e, id: string, targetDirectory: string): Promise<{ success: boolean; path?: string }> => {
    if (!isArchiveId(id)) return { success: false }
    const project = capturePilotProject()
    try {
      const directory = validateSandbox(targetDirectory, 'write')
      if (!hasGrantFor(directory, 'write')) return { success: false }
      return await withConversationMutex(id, async () => {
        const state = readPilot(id)
        if (state.status !== 'active' || !hasGrantFor(directory, 'write') || !isCurrentPilotProject(project)
          || (state.source.projectId !== null && pilotProjectIdentity(project) !== state.source.projectId)) return { success: false }
        validateSandbox(directory, 'write')
        const exported = await fsPromises.mkdtemp(path.join(directory, 'agent-ledger-export-'))
        try {
          await fsPromises.writeFile(path.join(exported, `${id}.json`), state.archive, { encoding: 'utf8', flag: 'wx' })
          if (state.originals !== null) {
            await fsPromises.writeFile(path.join(exported, `${id}.originals.json`), state.originals, { encoding: 'utf8', flag: 'wx' })
          }
          if (!isCurrentPilotProject(project)) throw new Error(t('error.requestCancelled'))
          return { success: true, path: exported }
        } catch {
          // 清理本次创建的空目录或未完成副本，源账本与归档都不写入。
          await fsPromises.rm(path.join(exported, `${id}.json`), { force: true })
          await fsPromises.rm(path.join(exported, `${id}.originals.json`), { force: true })
          await fsPromises.rmdir(exported)
          return { success: false }
        }
      })
    } catch {
      return { success: false }
    }
  })

  // Agent 工具结果使用内容哈希寻址；并发请求在同一路径的写入和校验完成后才共享回执。
  guardedHandle('fs:agent-result-write', async (_e, content: unknown, conversationId?: unknown, expectedProjectPath?: unknown): Promise<AgentResultWriteReceipt> => {
    try {
      if (typeof content !== 'string' || content.length > AGENT_RESULT_MAX_CHARS) return { success: false }
      if (conversationId !== undefined && !isAgentResultConversationId(conversationId)) return { success: false }
      const project = agentResultProject()
      if (expectedProjectPath !== undefined && (
        expectedProjectPath !== null && typeof expectedProjectPath !== 'string'
        || (typeof expectedProjectPath === 'string' ? path.resolve(expectedProjectPath) : null) !== project
      )) return { success: false, error: t('error.agentResultUnavailable') }
      const bytes = Buffer.from(content, 'utf8')
      const sourceHash = createHash('sha256').update(bytes).digest('hex')
      const target = path.join(AGENT_RESULT_DIR, `${sourceHash}.txt`)
      const write = async (): Promise<AgentResultWriteReceipt> => {
        const id = typeof conversationId === 'string' ? conversationId : undefined
        const pilotId = id ? conversationLedger()?.pilotProjectId(id) : undefined
        const scope = pilotId !== undefined ? capturePilotProject() : null
        const unavailable = () => ({ success: false, error: t('error.agentResultUnavailable') })
        if (agentResultProject() !== project
          || (scope && pilotId !== undefined && !canAccessPilotToolScope(scope, pilotId))
          || (id && pilotId === undefined && isFrozenArchive(id))) return unavailable()

        return withFileMutex(target, async (): Promise<AgentResultWriteReceipt> => {
          await fsPromises.mkdir(AGENT_RESULT_DIR, { recursive: true })
          try {
            await fsPromises.writeFile(target, bytes, { flag: 'wx' })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
          if (!await readVerifiedAgentResult(target, sourceHash)) return { success: false, error: t('error.agentResultIntegrity') }
          if (id) {
            const stillCurrent = () => agentResultProject() === project && (!scope || isCurrentPilotProject(scope))
            if (!stillCurrent()) return unavailable()
            await recordAgentResultReference(project, id, sourceHash)
            if (!stillCurrent()) return unavailable()
            if (scope) rememberPendingPilotResult(agentResultReceiptPath(project, id, sourceHash), scope)
            return { success: true, path: target, sourceHash, reference: { uri: `${AGENT_RESULT_URI_PREFIX}${sourceHash}`, conversationId: id } }
          }
          // 旧调用仍可使用本进程签发的精确文件授权。
          grantExternalFile(target)
          return { success: true, path: target, sourceHash }
        })
      }
      return typeof conversationId === 'string' ? await withConversationMutex(conversationId, write) : await write()
    } catch (error) {
      return { success: false, error: safeErrorMessage(error) }
    }
  })

  guardedHandle('fs:agent-result-read', async (_e, uri: unknown, conversationId: unknown, options: unknown) => {
    const unavailable = () => ({ success: false, content: '', error: t('error.agentResultUnavailable') })
    const sourceHash = getAgentResultHash(uri)
    if (!sourceHash || !isAgentResultConversationId(conversationId)) return unavailable()
    const project = agentResultProject()
    try {
      let bytes: Buffer | null
      const repo = conversationLedger()
      const projectId = repo?.pilotProjectId(conversationId)
      if (projectId !== undefined) {
        const scope = capturePilotProject()
        if (!canAccessPilotToolScope(scope, projectId)) return unavailable()
        const verified = repo!.readPilotToolResult(conversationId, projectId, sourceHash)
        const receipt = agentResultReceiptPath(project, conversationId, sourceHash)
        if (verified === undefined) {
          const pending = pendingPilotResults.get(receipt)
          if (!pending || !isCurrentPilotProject(pending)) return unavailable()
          // 仅允许本会话刚执行的结果在账本提交前回读，旧路径不能绕过账本授权。
          const result = reconcileToolResult(AGENT_RESULT_DIR, { projectPath: project, conversationId }, { uri, conversationId })
          if (result.status === 'integrity') return { success: false, content: '', error: t('error.agentResultIntegrity') }
          bytes = result.status === 'verified' ? result.bytes : null
        } else {
          pendingPilotResults.delete(receipt)
          if (verified === null) return { success: false, content: '', error: t('error.agentResultIntegrity') }
          bytes = verified
        }
        if (bytes === null || !isCurrentPilotProject(scope)) return unavailable()
      } else {
        if (isFrozenArchive(conversationId)) return unavailable()
        const receipt = await fsPromises.lstat(agentResultReceiptPath(project, conversationId, sourceHash))
        if (!receipt.isFile() || receipt.size !== 0) return unavailable()
        bytes = await readVerifiedAgentResult(path.join(AGENT_RESULT_DIR, `${sourceHash}.txt`), sourceHash)
        // 回读等待期间试点可能已切换权威来源，拒绝返回旧路径结果。
        if (agentResultProject() !== project || isFrozenArchive(conversationId)) return unavailable()
        if (!bytes) return { success: false, content: '', error: t('error.agentResultIntegrity') }
      }
      const spec = parseReadWindow(options)
      const content = bytes.toString('utf8')
      return { success: true, ...(spec.windowed ? windowFromFullText(content, spec) : { content }) }
    } catch {
      return unavailable()
    }
  })

  // ===== 工作流任务输出落盘（~/.novelforge/workflow-output/<runId>/<stepIndex>.txt，M2 CC §三.4） =====
  // 双轨补充通道：渲染层在既有 appendText 100ms 共享 flush 点把流式文本镜像到文件（fd 'w' 直写、
  // 显式字节偏移），内存 step.result 流式渲染不变；文件供崩溃恢复续读 + 尾部轮询。
  // 渲染进程不持有 NOVELFORGE_HOME 路径，目录由主进程统一定位（同 agent-archive/agent-results 惯例）。
  guardedHandle('fs:workflow-output-append', async (_e, runId: string, stepIndex: number, text: string) => {
    return workflowOutputStore.append(runId, stepIndex, text)
  })

  guardedHandle('fs:workflow-output-tail', async (_e, runId: string, stepIndex: number, options?: WorkflowOutputTailOptions) => {
    // M-7：直接引用共享类型（ipc-channels 两端同源）；readTail 内部已对数值入参做防御清洗
    return workflowOutputStore.readTail(runId, stepIndex, options)
  })

  guardedHandle('fs:workflow-output-delete-run', async (_e, runId: string) => {
    const res = await workflowOutputStore.deleteRun(runId)
    // W-3：清理失败不能静默——任务级清理不变量破坏（残留目录将由 7 天 sweep 兜底），主进程日志留痕
    if (!res.success) {
      logger.warn('FS', t('log.fs.workflowOutputDeleteFailed').replace('{err}', () => res.error ?? t('log.fs.unknownError')))
    }
    return res
  })

  // 崩溃残留兜底清理：超龄（7 天）run 目录删除；保留窗口内文件供「任务中途崩溃下次可续读」
  void workflowOutputStore.sweep(WORKFLOW_OUTPUT_RETENTION_MS).catch(() => {})
}

function readDirRecursive(dirPath: string): FileNode[] {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  return entries
    .filter((e) => !e.name.startsWith('.'))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name, DEFAULT_LOCALE)
    })
    .map((entry) => {
      const fullPath = path.join(dirPath, entry.name)
      if (entry.isDirectory()) {
        return { name: entry.name, path: fullPath, isDir: true, children: readDirRecursive(fullPath) }
      }
      return { name: entry.name, path: fullPath, isDir: false }
    })
}
