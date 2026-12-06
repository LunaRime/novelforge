import { t, type TextKey } from '../../../shared/locale'
import { BaseWorkflowCommand, CommandExecuteParams } from './base-command'
import { useProjectStore } from '../../../stores/project-store'
import { useCharacterStore } from '../../../stores/character-store'
import { appendOutputLanguage } from '../../prompt-templates'
import type { WritingReviewEvidence } from '../../../core'
import { ipc } from '../../ipc-client'
import { captureDraftProject, draftIdFromPath } from '../../draft-index'
import { buildDraftReview } from '../../../core'
import { useLLMStore } from '../../../stores/llm-store'
import { persistWorkflowReview } from '../draft-feedback'
import { WorkflowWaitingForAuthor } from '../workflow-waiting'
import { chapterCharacterConstraints, readChapterCharacterContext } from '../../characters/chapter-character-context'


async function fingerprint(content: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}
export interface ReviewChapterParams {
  draftPath: string
  draftContent: string
  chapterNumber: number
  /** 审稿维度侧重点（可选） */
  reviewFocus?: string
}

export class ReviewChapterCommand extends BaseWorkflowCommand<string> {
  constructor(private params: ReviewChapterParams) {
    super()
  }

  async execute({ callbacks, context }: CommandExecuteParams): Promise<string> {
    const project = useProjectStore.getState().currentProject
    if (!project) throw new Error(t('error.noProject'))
    const assertProject = captureDraftProject(project.path)
    const assertCurrent = () => {
      assertProject()
      if (context.cancelled) throw new Error(t('error.workflowCancelled'))
    }

    const draft = this.params.draftContent
    if (!draft) throw new Error(t('error.noDraft'))

    const scope = { projectPath: project.path, writeToken: project.writeToken, draftId: draftIdFromPath(this.params.draftPath) }
    const reviewState = await ipc.invoke('db:writing-review', scope, { kind: 'read' })
    assertCurrent()
    const baseDraft = await ipc.invoke('db:draft-get-full', scope.draftId)
    assertCurrent()
    if (!baseDraft || baseDraft.chapterNumber !== this.params.chapterNumber || baseDraft.content !== draft
      || reviewState.snapshot.content !== draft || reviewState.snapshot.target.revision !== String(baseDraft.updatedAt)) {
      throw new Error(t('tool.draftConflict'))
    }

    callbacks.log(t('log.review.starting'))
    callbacks.log(t('log.review.loadingSettings'))

    // 使用向量检索获取与待审章节相关的历史上下文（替代全局摘要）
    // ⚠️ M 级修复：统一走 retrieveContextForQuery——此前用草稿前 200 字做裸 kb:search
    //   （无范围/阈值）：对话/场景铺垫常命中无关片段 → 审稿者把无关内容当「前文」误报矛盾；
    //   检索 query 改用标题+关键事件+角色组合（buildChapterRAGQuery）
    let evidence: WritingReviewEvidence[] = []
    let chapterNames: string[] = []
    if (!project.characterPlanning || baseDraft.branchId === null) try {
      const { retrieveContextForQuery, buildChapterRAGQuery, DEFAULT_RAG_CONFIG } = await import('../../agent/rag-context-provider')
      const blueprint = await ipc.invoke('db:blueprint-get', this.params.chapterNumber)
      chapterNames = Array.isArray(blueprint?.characters) ? blueprint.characters : []
      const queryText = buildChapterRAGQuery({
        chapterNumber: this.params.chapterNumber,
        title: blueprint?.title ?? '',
        keyEvents: blueprint?.keyEvents ?? draft.slice(0, 300),
        characters: chapterNames,
      })
      const rag = await retrieveContextForQuery(queryText,
        { ...DEFAULT_RAG_CONFIG, maxTokens: 450, semantic: !context.writingCallLimits },
        this.params.chapterNumber, undefined, 'audit')
      evidence = rag?.evidence ?? []
    } catch { /* 来源暂不可用时保留本章检查。 */ }

    assertCurrent()
    const characterState = project.characterPlanning
      ? [chapterCharacterConstraints(project, chapterNames, useCharacterStore.getState().characters), await readChapterCharacterContext(project, this.params.chapterNumber, {
        alternateDraft: baseDraft.branchId !== null,
      })].filter(Boolean).join('\n\n')
      : await this.readCharacterStates()
    assertCurrent()
    const worldBuilding = await this.readWorldBuilding()

    // ⚠️ H 级修复：注入待回收伏笔清单——模板要求检查「伏笔完整性」但此前无基准数据，
    //    LLM 只能编造「前文埋了 XX 伏笔未回收」制造伪问题，或漏报真实断裂
    let foreshadowingList = ''
    try {
      const { loadAllForeshadowing } = await import('../../foreshadowing-manager')
      const pending = (await loadAllForeshadowing())
        .filter(f => !f.resolved && (f.setChapter ?? 0) <= this.params.chapterNumber)
        .sort((a, b) => (b.setChapter ?? 0) - (a.setChapter ?? 0))
        .slice(0, 8)
      if (pending.length > 0) {
        foreshadowingList = pending.map((f, i) =>
          t('inject.foreshadowItem')
            .replace(/\{index\}/g, () => String(i + 1))
            .replace(/\{chapter\}/g, () => String(f.setChapter))
            .replace(/\{content\}/g, () => String(f.content))
            .replace(/\{type\}/g, () => String(f.type))).join('\n')
      }
    } catch { /* 伏笔清单加载失败不阻断 */ }

    const getReviewModel = () => useLLMStore.getState().getModelForPurpose('review_chapter')
    const modelId = getReviewModel()
    let budgetPause: WorkflowWaitingForAuthor | undefined
    const review = await buildDraftReview({
      reviewId: crypto.randomUUID(),
      target: reviewState.snapshot.target, content: draft, evidenceHash: reviewState.snapshot.evidenceHash,
      modelId: modelId ?? '', evidence, fingerprint,
      isCurrent: () => {
        assertCurrent()
        return !budgetPause && getReviewModel() === modelId
      },
      inspect: async segment => {
        if (!modelId) throw new Error(t('error.noDefaultModel'))
        const request = JSON.stringify({
          previous: segment.previous, current: segment.text, evidence,
          characters: characterState.slice(0, 600), world: worldBuilding.slice(0, 600),
          foreshadowing: foreshadowingList.slice(0, 500), focus: this.params.reviewFocus?.slice(0, 300),
        })
        try {
          return await this.callLLM(request, appendOutputLanguage(t('writingReview.contract')), callbacks,
            { purpose: 'review_chapter', modelId, writingStage: 'review' }, context)
        } catch (error) {
          if (error instanceof WorkflowWaitingForAuthor) budgetPause = error
          throw error
        }
      },
    })

    assertCurrent()
    const latest = await ipc.invoke('db:draft-get-full', baseDraft.id)
    assertCurrent()
    if (!latest || latest.content !== draft || latest.updatedAt !== baseDraft.updatedAt || latest.branchId !== baseDraft.branchId) {
      throw new Error(t('tool.draftConflict'))
    }
    await ipc.invoke('db:writing-review', scope, { kind: 'report', report: review })
    assertCurrent()
    // 保留旧报告读取形状，在附属数据登记可核验的原文坐标及未完成的检查段。
    const reportContent = JSON.stringify({
      items: review.findings.map(finding => ({ ...finding, severity: finding.severity === 'blocking' ? 'warning' : 'suggestion' })),
      summary: t(review.status === 'incomplete' ? 'writingReview.incomplete'
        : review.status === 'needs-author' ? 'writingReview.needsAuthor' : 'writingReview.ready'),
      writingReview: review,
    }, null, 2)
    const { reviewIndex: revIndex } = await persistWorkflowReview({ baseDraftId: baseDraft.id, content: reportContent }, assertCurrent)
    const { useEditorStore } = await import('../../../stores/editor-store')
    assertCurrent()
    const pseudoReviewPath = `vela://draft/ch${this.params.chapterNumber}/v${baseDraft.version}/review${revIndex}`
    useEditorStore.getState().openFile({
      id: `review-${this.params.draftPath}-${revIndex}`,
      name: t('workflow.reviewReport').replace('{n}', String(this.params.chapterNumber)),
      type: 'review-report',
      content: reportContent,
      filePath: this.params.draftPath,
      reportPath: pseudoReviewPath,
      reviewReport: reportContent,
      chapterNumber: this.params.chapterNumber,
    })

    callbacks.log(t('log.review.done').replace('{revision}', String(revIndex)))
    if (budgetPause) throw budgetPause
    return reportContent
  }

  /** 角色枚举 → 本地化角色标签（未知枚举原样保留，避免改动既有数据语义） */
  private roleLabel(role?: string): string {
    if (!role) return t('common.unknownWord')
    const known: Record<string, TextKey> = {
      protagonist: 'characterRole.protagonist',
      antagonist: 'characterRole.antagonist',
      supporting: 'characterRole.supporting',
      extra: 'characterRole.extra',
    }
    return known[role] ? t(known[role]) : role
  }

  /** 分级角色状态注入 — 核心角色完整档案，配角精简 */
  private async readCharacterStates(): Promise<string> {
    try {
      const allChars = await ipc.invoke('db:character-get-all') as Array<{
        name: string; role: string; tier?: number; currentState?: Record<string, unknown>
      }>
      const tier1: string[] = []
      const tier2: string[] = []

      for (const card of allChars) {
        if (!card.name) continue
        const tier = card.tier ?? (card.role === 'protagonist' || card.role === 'antagonist' ? 1 : 2)
        const cs = card.currentState

        if (!cs) continue

        if (tier === 1) {
          tier1.push(
            t('inject.review.charStateTier1')
              .replace('{name}', () => card.name)
              .replace('{role}', () => this.roleLabel(card.role))
              .replace('{power}', () => String(cs.powerLevel || ''))
              .replace('{location}', () => String(cs.location || ''))
              .replace('{physical}', () => String(cs.physicalState || ''))
              .replace('{mental}', () => String(cs.mentalState || ''))
              .replace('{recent}', () => String(cs.recentEvents || ''))
          )
        } else if (tier === 2) {
          tier2.push(
            t('inject.review.charStateTier2')
              .replace('{name}', () => card.name)
              .replace('{role}', () => t('characterRole.supporting'))
              .replace('{location}', () => String(cs.location || ''))
              .replace('{recent}', () => String(cs.recentEvents || ''))
          )
        }
      }

      const parts: string[] = []
      if (tier1.length > 0) parts.push(tier1.join('\n'))
      if (tier2.length > 0) parts.push(tier2.join('\n'))
      return parts.length > 0 ? parts.join('\n') : t('common.noneYetPlaceholder')
    } catch { return t('common.readFailedPlaceholder') }
  }

  private async readWorldBuilding(): Promise<string> {
    const core = await ipc.invoke('db:project-core-get')
    return core?.worldbuilding || t('common.noneYetPlaceholder')
  }
}
