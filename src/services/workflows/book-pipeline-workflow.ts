import { draftUri } from '../vela-protocol'
/**
 * 整本流水线 — 逐章串行执行「写稿 → 自审/重写 → 定稿 → 知识库/记忆」。
 *
 * 背景（2026-10-21 实例测试）：
 *   `generate_draft` 的区间模式只是把每一章独立启动；第 2 章起的前置校验要求
 *   前一章已定稿且后处理通过，于是 1–5 实际只启动了第 1 章，其余章节静默中止。
 *   本工作流把“前一章定稿完成”显式做成下一步的前置条件，避免 Agent 误报
 *   “2–5 章等待中、会自动继续”。
 *
 * 设计约束：
 *   - 严格串行：一章的 finalize 后处理（含 KB 导入、章节记忆）通过后才进入下一章；
 *   - 可恢复：已定稿章节跳过；已有未定稿草稿默认复用，避免重复生成；
 *   - 待作者处置时暂停在当前章；写稿或后处理失败时保留本次产物与失败步骤。
 */
import type {
  StepCallbacks,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowParams,
  WorkflowStep,
} from '../../stores/workflow-store'
import { t } from '../../shared/locale'
import { ipc } from '../ipc-client'
import { captureDraftWorkflowSource } from '../draft-index'
import { useProjectStore } from '../../stores/project-store'
import { computeTextStats } from '../text-stats'
import { assessDraftQuality, type DraftQualityReport } from '../text-quality-guard'
import { getChapterFinalizeScope, readPostProcessStatus } from './workflow-utils'
import { registerWorkflow } from './workflow-registry'
import { WorkflowWaitingForAuthor } from './workflow-waiting'
import { workflowDraftReceipt } from './workflow-draft-receipt'
import type { ChapterInfo } from './chapter-workflow'

export interface BookPipelineParams {
  chapterStart: number
  chapterEnd: number
  /** 是否在定稿前执行自审 + 必要时重写（默认 true） */
  autoReview?: boolean
  /** 复用已有未定稿草稿（默认 true）；false 时强制重新写稿 */
  reuseExistingDrafts?: boolean
  automaticGrantId?: string
  maxCalls?: number
  maxCostUsd?: number
  /** 旧检查点继续使用原步骤索引，但仍须通过新版准入。 */
  legacyPlan?: boolean
}

interface DraftSnapshot {
  id: number
  version: number
  /** 旧检查点可能没有修订字段。定稿仍会按最新报告的当前版本核对。 */
  revision?: number
  filePath: string
  content: string
}

/** 纯函数：生成逐章步骤计划（供测试与步骤构建共用） */
export function buildBookPipelinePlan(params: BookPipelineParams): Array<{
  chapterNumber: number
  phase: 'write' | 'review' | 'finalize'
}> {
  const plan: Array<{ chapterNumber: number; phase: 'write' | 'review' | 'finalize' }> = []
  for (let n = params.chapterStart; n <= params.chapterEnd; n++) {
    plan.push({ chapterNumber: n, phase: 'write' })
    if (params.autoReview !== false) plan.push({ chapterNumber: n, phase: 'review' })
    if (params.autoReview !== false || params.legacyPlan) plan.push({ chapterNumber: n, phase: 'finalize' })
  }
  return plan
}

function draftKey(chapterNumber: number): string {
  return `book_pipeline:draft:${chapterNumber}`
}

function selfReviewKey(chapterNumber: number): string {
  return `book_pipeline:proposal:${chapterNumber}`
}

function skipKey(chapterNumber: number): string {
  return `book_pipeline:skip:${chapterNumber}`
}

async function loadChapterInfo(chapterNumber: number): Promise<ChapterInfo> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bp = await ipc.invoke('db:blueprint-get', chapterNumber) as any
  if (!bp) {
    throw new Error(t('workflow.bookPipelineMissingBlueprint').replace('{n}', String(chapterNumber)))
  }
  return {
    chapterNumber,
    title: (bp.title as string) || t('tool.chapterTag').replace('{n}', String(chapterNumber)),
    role: (bp.role as string) || '',
    purpose: (bp.purpose as string) || '',
    characters: Array.isArray(bp.characters) ? (bp.characters as string[]) : [],
    keyEvents: (bp.keyEvents as string) || '',
    suspenseHook: bp.suspenseHook as string | undefined,
    userGuidance: bp.userGuidance as string | undefined,
  }
}

async function loadLatestDraft(chapterNumber: number): Promise<DraftSnapshot | null> {
  const drafts = await ipc.invoke('db:draft-list', chapterNumber)
  if (!Array.isArray(drafts)) return null
  const active = drafts
    .filter(d => d && d.branchId == null && d.status !== 'archived' && d.status !== 'finalized')
    .sort((a, b) => b.version - a.version)
  const latest = active[0]
  if (!latest?.id) return null
  return loadDraftReceipt(chapterNumber, latest.id)
}

/** 逐步传递保存回执。章号只用于范围核对，不能替代草稿身份。 */
async function loadDraftReceipt(chapterNumber: number, id: unknown, expectedContent?: string, expectedRevision?: number): Promise<DraftSnapshot | null> {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null
  const full = await ipc.invoke('db:draft-get-full', id)
  if (!full?.content || full.branchId != null || full.chapterNumber !== chapterNumber || ['archived', 'finalized'].includes(full.status)
    || (expectedContent !== undefined && full.content !== expectedContent)
    || (expectedRevision !== undefined && full.updatedAt !== expectedRevision)) return null
  return { id, version: full.version, revision: full.updatedAt, filePath: draftUri(id), content: full.content }
}

function readDraftFromContext(context: WorkflowContext, chapterNumber: number): DraftSnapshot | null {
  const value = context.data[draftKey(chapterNumber)]
  if (!value || typeof value !== 'object') return null
  const draft = value as Partial<DraftSnapshot>
  if (typeof draft.id !== 'number' || typeof draft.content !== 'string' || !draft.filePath) return null
  return draft as DraftSnapshot
}

function saveDraftToContext(context: WorkflowContext, chapterNumber: number, draft: DraftSnapshot): void {
  context.data[draftKey(chapterNumber)] = draft
}

/** 已定稿章节的空洞/失配后处理不能直接跳过——否则下一章 guard 会以更难懂的方式失败 */
async function assertFinalizedChapterHealthy(chapterNumber: number): Promise<void> {
  const status = await readPostProcessStatus('', getChapterFinalizeScope(chapterNumber))
  // 旧版定稿可能没有状态文件：与 workflow-guards 的兼容口径一致，缺失时放行
  if (status && !status.allCriticalPassed) {
    throw new WorkflowWaitingForAuthor(t('workflow.bookPipelineFinalizeUnhealthy').replace('{n}', String(chapterNumber)))
  }
}

function logDraftLength(callbacks: StepCallbacks, chapterNumber: number, content: string): void {
  const project = useProjectStore.getState().currentProject
  const target = project?.novelConfig.wordsPerChapter ?? 0
  const words = computeTextStats(content).novelWordCount
  if (target > 0) {
    callbacks.log(t('workflow.bookPipelineDraftDone')
      .replace('{n}', String(chapterNumber))
      .replace('{words}', String(words))
      .replace('{target}', String(target)))
  }
}

async function ensureDraftQuality(
  chapterNumber: number,
  info: ChapterInfo,
  initial: DraftSnapshot,
  step: WorkflowStep,
  context: WorkflowContext,
  callbacks: StepCallbacks,
  options: { allowRepair: boolean },
): Promise<DraftSnapshot> {
  const target = useProjectStore.getState().currentProject?.novelConfig.wordsPerChapter ?? 2000
  let draft = initial
  let report: DraftQualityReport = assessDraftQuality(draft.content, target)
  callbacks.log(t('workflow.bookPipelineQuality')
    .replace('{n}', String(chapterNumber))
    .replace('{words}', String(report.words))
    .replace('{min}', String(report.minWords))
    .replace('{max}', String(report.maxWords)))

  // 循环重复是硬故障。保留出错稿供比对，并为本次新稿另存一次修复候选。
  if (report.severity === 'block' && report.repetition.runaway) {
    if (!options.allowRepair) {
      throw new Error(t('workflow.bookPipelineQualityBlocked')
        .replace('{n}', String(chapterNumber))
        .replace('{reason}', report.reason))
    }
    callbacks.log(t('workflow.bookPipelineRegenerateRunaway')
      .replace('{n}', String(chapterNumber))
      .replace('{count}', String(report.repetition.maxRepeat)))
    const { GenerateDraftCommand } = await import('./commands/generate-draft.command')
    const antiLoop = [
      '【硬约束，最高优先级】',
      `本章正文必须控制在 ${report.minWords}–${report.maxWords} 字。`,
      '严禁重复同一段落、同一句式或同一信息；每段必须推进情节或人物状态。',
      '如果发现自己在重复，立即换场景或结束本章，不得循环复写。',
    ].join('\n')
    await new GenerateDraftCommand({
      ...info,
      userGuidance: [info.userGuidance, antiLoop].filter(Boolean).join('\n'),
    }, 'repair').execute({ step, context, callbacks })
    const regenerated = await loadDraftReceipt(chapterNumber, context.data.draftId, context.data.draftContent as string)
    if (!regenerated) throw new Error(t('workflow.bookPipelineDraftMissing').replace('{n}', String(chapterNumber)))
    draft = regenerated
    report = assessDraftQuality(draft.content, target)
  }

  // 字数偏离只对本次新生成的稿子做一次自动修补；复用稿保持原样，仅提示
  if (options.allowRepair && report.severity === 'warn') {
    const direction = report.words > report.maxWords ? '压缩' : '扩写'
    callbacks.log(t('workflow.bookPipelineRepairLength')
      .replace('{n}', String(chapterNumber))
      .replace('{direction}', direction)
      .replace('{words}', String(report.words))
      .replace('{min}', String(report.minWords))
      .replace('{max}', String(report.maxWords)))
    const { RefineDraftCommand } = await import('./commands/refine-draft.command')
    await new RefineDraftCommand({
      draftPath: draft.filePath,
      draftContent: draft.content,
      chapterNumber,
      chapterInfo: info,
      userRefinePrompt: `请将本章正文${direction}到 ${report.minWords}–${report.maxWords} 字（目标 ${Math.round((report.minWords + report.maxWords) / 2)} 字）。保留全部关键事件、人物关系、伏笔和结尾钩子；不要重复段落，不要增加无关情节。当前约 ${report.words} 字。`,
    }).execute({ step, context, callbacks })
    // 修稿命令产生待采纳提案。作者合并前，原保存版本仍是本次流程的产物。
  }

  if (report.severity === 'block') {
    throw new Error(t('workflow.bookPipelineQualityBlocked')
      .replace('{n}', String(chapterNumber))
      .replace('{reason}', report.reason))
  }
  // 字数区间是软约束：修补一轮后仍偏离不阻断整本流水线，只留记录
  if (report.severity === 'warn') {
    callbacks.log(t('workflow.bookPipelineQualityWarn')
      .replace('{n}', String(chapterNumber))
      .replace('{words}', String(report.words))
      .replace('{min}', String(report.minWords))
      .replace('{max}', String(report.maxWords)))
    return draft
  }
  callbacks.log(t('workflow.bookPipelineQualityOk')
    .replace('{n}', String(chapterNumber))
    .replace('{words}', String(report.words)))
  return draft
}

async function executeWriteStep(
  chapterNumber: number,
  params: BookPipelineParams,
  step: WorkflowStep,
  context: WorkflowContext,
  callbacks: StepCallbacks,
  assertSource: () => void,
): Promise<void> {
  assertSource()
  if (chapterNumber > params.chapterStart) {
    if (!await ipc.invoke('db:draft-get-finalized', chapterNumber - 1)) throw new WorkflowWaitingForAuthor(t('writingReview.waiting'))
    await assertFinalizedChapterHealthy(chapterNumber - 1)
  }
  const finalized = await ipc.invoke('db:draft-get-finalized', chapterNumber)
  assertSource()
  if (finalized) {
    await assertFinalizedChapterHealthy(chapterNumber)
    assertSource()
    context.data[skipKey(chapterNumber)] = true
    callbacks.log(t('workflow.bookPipelineSkipFinalized').replace('{n}', String(chapterNumber)))
    return
  }

  const receipt = await workflowDraftReceipt(context, step, 'write')
  const original = receipt?.saved ? await loadDraftReceipt(chapterNumber, receipt.saved.id, receipt.saved.content, receipt.saved.updatedAt) : null
  assertSource()
  if (receipt?.saved && !original) throw new Error(t('tool.draftConflict'))
  const reused = !original && params.reuseExistingDrafts !== false ? await loadLatestDraft(chapterNumber) : null
  let draft = original ?? reused
  if (reused) {
    callbacks.log(t('workflow.bookPipelineReuseDraft')
      .replace('{n}', String(chapterNumber))
      .replace('{version}', String(reused.version)))
  } else if (!draft) {
    const chapterInfo = await loadChapterInfo(chapterNumber)
    const { GenerateDraftCommand } = await import('./commands/generate-draft.command')
    assertSource()
    await new GenerateDraftCommand(chapterInfo).execute({ step, context, callbacks })
    draft = await loadDraftReceipt(chapterNumber, context.data.draftId, context.data.draftContent as string)
  }
  if (!draft) {
    throw new Error(t('workflow.bookPipelineDraftMissing').replace('{n}', String(chapterNumber)))
  }

  const info = await loadChapterInfo(chapterNumber)
  assertSource()
  draft = await ensureDraftQuality(chapterNumber, info, draft, step, context, callbacks, { allowRepair: !reused })
  saveDraftToContext(context, chapterNumber, draft)
  logDraftLength(callbacks, chapterNumber, draft.content)
}

async function executeReviewStep(
  chapterNumber: number,
  params: BookPipelineParams,
  step: WorkflowStep,
  context: WorkflowContext,
  callbacks: StepCallbacks,
  assertSource: () => void,
): Promise<void> {
  assertSource()
  if (context.data[skipKey(chapterNumber)] === true) return
  if (params.autoReview === false) {
    callbacks.log(t('workflow.bookPipelineReviewSkipped').replace('{n}', String(chapterNumber)))
    return
  }

  const selected = readDraftFromContext(context, chapterNumber)
  if (!selected) throw new Error(t('workflow.bookPipelineDraftMissing').replace('{n}', String(chapterNumber)))
  const current = await ipc.invoke('db:draft-get-full', selected.id)
  if (current?.status === 'finalized' && current.chapterNumber === chapterNumber && current.branchId == null) return
  const draft = await loadDraftReceipt(chapterNumber, selected.id, selected.content, selected.revision)
  if (!draft) throw new WorkflowWaitingForAuthor(t('writingReview.waiting'))
  const info = await loadChapterInfo(chapterNumber)
  const { SelfReviewCommand } = await import('./commands/self-review.command')
  assertSource()
  const proposal = await new SelfReviewCommand({
    chapterNumber,
    chapterTitle: info.title,
    draftId: draft.id,
    expectedContent: draft.content,
  }).execute({ step, context, callbacks })

  context.data[selfReviewKey(chapterNumber)] = proposal?.proposalId
  const { ReviewChapterCommand } = await import('./commands/review-chapter.command')
  assertSource()
  await new ReviewChapterCommand({ chapterNumber, draftPath: draft.filePath, draftContent: draft.content })
    .execute({ step, context, callbacks })
}

async function executeFinalizeStep(
  chapterNumber: number, params: BookPipelineParams,
  step: WorkflowStep,
  context: WorkflowContext,
  callbacks: StepCallbacks,
  assertSource: () => void,
): Promise<void> {
  assertSource()
  if (context.data[skipKey(chapterNumber)] === true) return
  const selected = readDraftFromContext(context, chapterNumber)
  if (selected) {
    const current = await ipc.invoke('db:draft-get-full', selected.id)
    assertSource()
    if (current?.status === 'finalized' && current.chapterNumber === chapterNumber && current.branchId == null) {
      // 作者可通过编辑器采纳提案并重审原稿身份，整个任务继续等待该正式稿的后处理。
      await assertFinalizedChapterHealthy(chapterNumber)
      return
    }
  }
  const draft = selected ? await loadDraftReceipt(chapterNumber, selected.id, selected.content, selected.revision) : null
  assertSource()
  if (!draft) throw new WorkflowWaitingForAuthor(t('writingReview.waiting'))
  const info = await loadChapterInfo(chapterNumber)
  assertSource()
  // 定稿前只有硬故障（循环重复 / 字数膨胀到硬上限）才拦；字数区间偏离属软约束
  const target = useProjectStore.getState().currentProject?.novelConfig.wordsPerChapter ?? 2000
  const report = assessDraftQuality(draft.content, target)
  if (report.severity === 'block') {
    throw new Error(t('workflow.bookPipelineQualityBlocked')
      .replace('{n}', String(chapterNumber))
      .replace('{reason}', report.reason))
  }

  const project = useProjectStore.getState().currentProject
  if (!project) throw new WorkflowWaitingForAuthor(t('writingReview.waiting'))
  const scope = { projectPath: project.path, writeToken: project.writeToken, draftId: draft.id }
  const available = await ipc.invoke('db:writing-review', scope, { kind: 'read' })
  assertSource()
  if (available.snapshot.content !== draft.content || available.report?.status !== 'ready') {
    throw new WorkflowWaitingForAuthor(t('writingReview.waiting'))
  }
  let authorizationId = available.authorizationId
  const pendingId = context.data[selfReviewKey(chapterNumber)]
  const pendingProposal = typeof pendingId === 'number' && (await ipc.invoke('db:revision-get-full', pendingId))?.status === 'pending'
  if (params.automaticGrantId && !authorizationId && !pendingProposal) {
    try {
      const approved = await ipc.invoke('db:writing-review', scope, { kind: 'authorize', reportId: available.report.id,
        revision: available.snapshot.target.revision, rangeId: params.automaticGrantId })
      authorizationId = approved.authorizationId
    } catch { /* 范围未授权或已撤销时，等待作者。 */ }
  }
  assertSource()
  if (!authorizationId) throw new WorkflowWaitingForAuthor(t('writingReview.waiting'))

  const { FinalizeChapterCommand } = await import('./commands/finalize-chapter.command')
  assertSource()
  await new FinalizeChapterCommand({
    draftPath: draft.filePath,
    draftContent: draft.content,
    chapterNumber,
    chapterInfo: info, finalizationProof: { reportId: available.report.id, authorizationId },
  }).execute({ step, context, callbacks })

  assertSource()
  const status = await readPostProcessStatus('', getChapterFinalizeScope(chapterNumber))
  assertSource()
  if (status && !status.allCriticalPassed) {
    throw new WorkflowWaitingForAuthor(t('workflow.bookPipelineFinalizeUnhealthy').replace('{n}', String(chapterNumber)))
  }
  const finalized = await ipc.invoke('db:draft-get-finalized', chapterNumber)
  assertSource()
  if (!finalized) {
    throw new Error(t('workflow.bookPipelineFinalizeMissing').replace('{n}', String(chapterNumber)))
  }
  callbacks.log(t('workflow.bookPipelineChapterDone').replace('{n}', String(chapterNumber)))
}

export function createBookPipelineWorkflow(params: BookPipelineParams): WorkflowDefinition {
  const assertSource = captureDraftWorkflowSource()
  const plan = buildBookPipelinePlan(params)
  const total = params.chapterEnd - params.chapterStart + 1
  const steps = plan.map((item) => {
    const n = item.chapterNumber
    if (item.phase === 'write') {
      return {
        name: t('workflow.bookPipelineWrite').replace('{n}', String(n)),
        description: t('workflow.bookPipelineWriteDesc').replace('{n}', String(n)),
        executor: async (step: WorkflowStep, context: WorkflowContext, callbacks: StepCallbacks) => {
          context.writingCallLimits = { maxCalls: params.maxCalls ?? Math.min(total * 12, 1200), maxCostUsd: params.maxCostUsd }
          return executeWriteStep(n, params, step, context, callbacks, assertSource)
        },
      }
    }
    if (item.phase === 'review') {
      return {
        name: t('workflow.bookPipelineReview').replace('{n}', String(n)),
        description: t('workflow.bookPipelineReviewDesc').replace('{n}', String(n)),
        executor: async (step: WorkflowStep, context: WorkflowContext, callbacks: StepCallbacks) => {
          context.writingCallLimits = { maxCalls: params.maxCalls ?? Math.min(total * 12, 1200), maxCostUsd: params.maxCostUsd }
          return executeReviewStep(n, params, step, context, callbacks, assertSource)
        },
      }
    }
    return {
      name: t('workflow.bookPipelineFinalize').replace('{n}', String(n)),
      description: t('workflow.bookPipelineFinalizeDesc').replace('{n}', String(n)),
      executor: async (step: WorkflowStep, context: WorkflowContext, callbacks: StepCallbacks) =>
        executeFinalizeStep(n, params, step, context, callbacks, assertSource),
    }
  })

  return {
    type: 'book_pipeline',
    title: t('workflow.bookPipelineTitle')
      .replace('{start}', String(params.chapterStart))
      .replace('{end}', String(params.chapterEnd)),
    steps,
    rehydrateParams: { ...params, writingPolicyVersion: 1 } as WorkflowParams,
    onComplete: {
      mode: 'open',
      message: t('workflow.bookPipelineDone')
        .replace('{start}', String(params.chapterStart))
        .replace('{end}', String(params.chapterEnd))
        .replace('{total}', String(total)),
    },
  }
}

// 顶层自注册（checkpoint 恢复时需要）
registerWorkflow('book_pipeline', (p) => createBookPipelineWorkflow({ ...(p as unknown as BookPipelineParams),
  legacyPlan: p.legacyPlan === true || p.writingPolicyVersion === undefined }))
