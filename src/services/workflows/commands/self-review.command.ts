/**
 * SelfReviewCommand — 迭代式自省（终审 Agent）
 *
 * 流程（最多 2 轮）：
 *   初稿 → 审计报告（六类审计，复用定稿审计上下文）→ 终审 Agent 给 1.2.3. 修改建议清单
 *   → 主 AI 根据清单重写 → 再次审计 → 循环。
 *
 * 自审结果作为待合并提案交给作者。重写稿过短（< 初稿 50%）视为本轮异常。
 */
import { BaseWorkflowCommand, CommandExecuteParams } from './base-command'
import { t } from '../../../shared/locale'
import { ipc } from '../../ipc-client'
import { computeTextStats } from '../../text-stats'
import { captureDraftWorkflowSource } from '../../draft-index'
import { workflowStepOperationId } from '../workflow-draft-receipt'
import { useProjectStore } from '../../../stores/project-store'
import { draftUri } from '../../vela-protocol'

/** 终审 Agent systemRole：只审不改，输出可执行的修改建议 */
const getReviewerSystem = (): string => t('prompt.selfReview.reviewerSystem')

/** 重写 Agent systemRole：落实建议的写手 */
const getRewriterSystem = (): string => t('prompt.selfReview.rewriterSystem')

export class SelfReviewCommand extends BaseWorkflowCommand<{ proposalId: number } | void> {
  constructor(private params: {
    chapterNumber: number
    chapterTitle: string
    /** 初稿草稿 id（写稿步骤产出） */
    draftId: number
    expectedContent?: string
  }) {
    super()
  }

  async execute({ callbacks, context, step }: CommandExecuteParams): Promise<{ proposalId: number } | void> {
    const assertCurrent = captureDraftWorkflowSource()
    const project = useProjectStore.getState().currentProject
    if (!project) throw new Error(t('error.noProject'))
    const scope = { projectPath: project.path, writeToken: project.writeToken }
    const operationId = await workflowStepOperationId(context, step, 'self-review') ?? crypto.randomUUID().replaceAll('-', '').repeat(2)
    const receipt = await ipc.invoke('db:revision-creation-receipt', scope, operationId)
    assertCurrent()
    // 自审只读上一阶段实际保存的稿件，另存其它版本不会改变本次目标。
    const full = await ipc.invoke('db:draft-get-full', this.params.draftId)
    if (!full?.content?.trim() || full.chapterNumber !== this.params.chapterNumber
      || (this.params.expectedContent !== undefined && full.content !== this.params.expectedContent)) {
      callbacks.log(t('log.selfReview.unreadable'))
      return
    }

    if (receipt) {
      if (full.contentHash !== receipt.expectedHash || full.updatedAt !== receipt.expectedUpdatedAt) throw new Error(t('tool.draftConflict'))
      const proposal = await ipc.invoke('db:revision-get-full', receipt.id)
      assertCurrent()
      if (proposal?.baseDraftId !== full.id) throw new Error(t('tool.draftConflict'))
      return proposal.status === 'pending' ? { proposalId: receipt.id } : undefined
    }
    const { collectAuditContext, auditText } = await import('../../audit/audit-context')
    const ctx = await collectAuditContext(this.params.chapterNumber)
    assertCurrent()
    let current = full.content
    let rewrote = false
    let rounds = 0

    for (let round = 1; round <= 2; round++) {
      rounds = round
      const audit = auditText(ctx, current)
      if (audit.passed) {
        callbacks.log(t('log.selfReview.passed').replace('{round}', String(round)))
        break
      }
      callbacks.log(t('log.selfReview.issuesFound')
        .replace('{round}', String(round))
        .replace('{count}', String(audit.issues.length))
        .replace('{summary}', audit.summary))

      // ===== 1. 终审 Agent：审计报告 → 修改建议清单 =====
      const issueText = audit.issues
        .map((iss, i) => `${i + 1}. [${iss.kind}] ${iss.message}`)
        .join('\n')
      // 返工建议只取首尾样本。定稿所需的完整覆盖由独立审稿步骤负责。
      const draftPreview = current.length <= 4500
        ? current
        : current.slice(0, 1500) + '\n\n[中段略]...\n\n' + current.slice(-3000)
      const reviewerPrompt =
        t('prompt.selfReview.reviewerTitle') + '\n' + issueText + '\n\n' +
        t('prompt.selfReview.draftPreviewTitle') + '\n' + draftPreview + '\n\n' +
        t('prompt.selfReview.reviewerTask')
      // ⚠️ M 级修复：审稿人路由到独立审稿模型（purpose 分派——同模型自审对判断类纠错效果有限）
      const suggestions = await this.callLLM(reviewerPrompt, getReviewerSystem(), callbacks, { purpose: 'review_chapter', writingStage: 'review' }, context)
      if (!suggestions.trim()) {
        callbacks.log(t('log.selfReview.noSuggestions'))
        break
      }
      callbacks.log(t('log.selfReview.suggestions')
        .replace('{suggestions}', suggestions.slice(0, 500) + (suggestions.length > 500 ? '…' : '')))

      // ===== 2. 主 AI 根据清单重写 =====
      const rewritePrompt =
        t('prompt.selfReview.suggestionTitle') + '\n' + suggestions + '\n\n' +
        t('prompt.selfReview.fullDraftTitle') + '\n' + current + '\n\n' +
        t('prompt.selfReview.rewriteTask')
      const rewritten = await this.callLLM(rewritePrompt, getRewriterSystem(), callbacks, { purpose: 'refine_chapter', writingStage: 'rewrite' }, context)

      // 防御：重写稿异常（过短 = 截断/拒答）→ 放弃本轮，保留当前稿
      if (rewritten.trim().length < current.trim().length * 0.5) {
        callbacks.log(t('log.selfReview.rewriteTooShort'))
        break
      }
      // ⚠️ M 级修复：关键情节保留检查——重写稿可悄悄删掉/篡改关键事件而不被拦截；
      //   取本章蓝图 keyEvents 关键词，重写稿命中不足半数则放弃本轮（确定性闸门）
      try {
        const bp = await ipc.invoke('db:blueprint-get', this.params.chapterNumber) as { keyEvents?: string } | null
        if (bp?.keyEvents) {
          const keywords = String(bp.keyEvents)
            .split(/[，,。；;、\s]+/)
            .filter(s => s.length >= 2)
            .slice(0, 5)
          if (keywords.length > 0) {
            const hit = keywords.filter(k => rewritten.includes(k)).length
            if (hit < Math.max(1, Math.ceil(keywords.length / 2))) {
              callbacks.log(t('log.selfReview.keyEventsLost').replace('{hit}', String(hit)).replace('{total}', String(keywords.length)))
              break
            }
          }
        }
      } catch { /* 蓝图读取失败不阻断 */ }
      current = rewritten
      rewrote = true
    }

    // 自审绑定原稿和修订，作者在差异窗口确认后才会改变正文。
    if (rewrote) {
      assertCurrent()
      if (context.cancelled) throw new Error(t('error.workflowCancelled'))
      const created = await ipc.invoke('db:revision-create', {
        baseDraftId: full.id, revisionIndex: 0, revisionType: 'review-fix', content: current,
        wordCount: computeTextStats(current).novelWordCount,
        source: { ...scope, operationId, expectedHash: full.contentHash, expectedUpdatedAt: full.updatedAt },
      })
      if (!created.success || !created.id) throw new Error(t('tool.draftConflict'))
      const { useEditorStore } = await import('../../../stores/editor-store')
      assertCurrent()
      const path = draftUri(full.id)
      useEditorStore.getState().openFile({
        id: `diff-${path}-${created.id}`,
        name: t('workflow.refineMerge').replace('{n}', String(this.params.chapterNumber)),
        type: 'diff', filePath: path, originalContent: full.content, content: current,
        revisionPath: String(created.id), chapterNumber: this.params.chapterNumber,
      })
      callbacks.log(t('writingReview.proposalSaved'))
      return { proposalId: created.id }
    }
    callbacks.log(t('log.selfReview.done').replace('{rounds}', String(rounds)))

  }
}
