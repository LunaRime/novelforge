import { useState, useMemo } from 'react'
import { AlertTriangle, CheckCircle, Info, Sparkles, HelpCircle, Quote } from 'lucide-react'
import { cn } from '../../lib/utils'
import { useTranslation } from '../../hooks/useTranslation'
import type { TextKey } from '../../shared/locale'
import { Button } from '../ui/Button'
import { SemanticLabel, type SemanticIconName } from '../ui/SemanticLabel'
import MarkdownContent from '../ui/MarkdownContent'
import { Disclosure } from '../ui/Disclosure'
import AIActionDialog from './AIActionDialog'
import { useProjectStore } from '../../stores/project-store'
import { captureDraftProject } from '../../services/draft-index'
import { startWorkflow } from '../../services/workflows/start-workflow'
import { toast } from '../ui/Toast'
import { parseReport, type ReviewIssue } from './review-report-parser'

interface ReviewReportProps {
  /** 原始审稿报告文本（JSON 或旧版 markdown） */
  reportText: string
  /** 审稿报告关联的草稿路径（用于触发修稿） */
  draftPath?: string
  /** 章节号 */
  chapterNumber?: number
}


// ===== 视觉配置 =====

type TFunc = (key: TextKey) => string

function getSeverityMeta(t: TFunc): Record<ReviewIssue['severity'], {
  label: string
  icon: SemanticIconName
  actionLabel: string
  colorClass: string
  bgClass: string
  borderClass: string
}> {
  return {
    error: {
      label: t('review.critical'),
      icon: 'error',
      actionLabel: t('review.fixStrongly'),
      colorClass: 'text-[var(--color-error)]',
      bgClass: 'bg-[rgba(var(--color-error-rgb),0.1)]',
      borderClass: 'border-[rgba(var(--color-error-rgb),0.3)]',
    },
    warning: {
      label: t('review.suggestion'),
      icon: 'warning',
      actionLabel: t('review.fixOptional'),
      colorClass: 'text-[var(--color-warning)]',
      bgClass: 'bg-[rgba(var(--color-warning-rgb),0.1)]',
      borderClass: 'border-[rgba(var(--color-warning-rgb),0.3)]',
    },
    pass: {
      label: t('review.passed'),
      icon: 'success',
      actionLabel: t('review.noAction'),
      colorClass: 'text-[var(--color-success)]',
      bgClass: 'bg-[rgba(var(--color-success-rgb),0.1)]',
      borderClass: 'border-[rgba(var(--color-success-rgb),0.3)]',
    },
  }
}

/** 审稿报告查看器 */
export default function ReviewReport({ reportText, draftPath, chapterNumber }: ReviewReportProps) {
  const { t } = useTranslation()
  const currentProject = useProjectStore(s => s.currentProject)
  const severityMeta = useMemo(() => getSeverityMeta(t), [t])

  const { issues: rawIssues, summary, parseFailed } = parseReport(reportText)
  // 将默认分类名「综合检查」替换为本地化文本
  const comprehensiveCheckLabel = t('review.comprehensiveCheck')
  const issues = useMemo(() => rawIssues.map(issue => ({
    ...issue,
    category: issue.category === '综合检查' ? comprehensiveCheckLabel : issue.category,
  })), [rawIssues, comprehensiveCheckLabel])

  const [showRefineDialog, setShowRefineDialog] = useState(false)
  const [userRefinePrompt, setUserRefinePrompt] = useState('')
  const [processing, setProcessing] = useState(false)
  const [showLegend, setShowLegend] = useState(false)

  // 按分类分组
  const categories = new Map<string, ReviewIssue[]>()
  for (const issue of issues) {
    const list = categories.get(issue.category) || []
    list.push(issue)
    categories.set(issue.category, list)
  }

  // 统计
  const errorCount = issues.filter((i) => i.severity === 'error').length
  const warningCount = issues.filter((i) => i.severity === 'warning').length
  const passCount = issues.filter((i) => i.severity === 'pass').length

  /** 根据审稿意见修稿 */
  const doRefineFromReview = async () => {
    if (!draftPath || !currentProject) return
    setProcessing(true)
    setShowRefineDialog(false)
    try {
      const assertProject = captureDraftProject(currentProject.path)
      const { parseDraftMeta } = await import('../../services/workflows/chapter-workflow')
      assertProject()
      const meta = await parseDraftMeta(draftPath)
      assertProject()
      if (!meta || (chapterNumber !== undefined && meta.chapterNumber !== chapterNumber)) throw new Error(t('error.noBaseDraft'))
      const { readDraftBody } = await import('../../stores/draft-store')
      assertProject()
      const draftContent = await readDraftBody(draftPath)
      assertProject()
      await startWorkflow({ workflow: 'refine', chapterNumber: meta.chapterNumber, draft: {
        chapterTitle: t('chapter.nLabel').replace('{n}', String(meta.chapterNumber)),
        draftPath, draftContent, reviewReport: reportText,
        userRefinePrompt: userRefinePrompt.trim() || undefined,
      } })
    } catch (error) {
      toast.error(t('error.polishFailed').replace('{error}', String(error)))
    } finally {
      setProcessing(false)
    }
  }

  const SeverityIcon = ({ severity }: { severity: string }) => {
    if (severity === 'error') return <AlertTriangle size={14} className="text-[var(--color-error)] flex-shrink-0" />
    if (severity === 'warning') return <AlertTriangle size={14} className="text-[var(--color-warning)] flex-shrink-0" />
    return <CheckCircle size={14} className="text-[var(--color-success)] flex-shrink-0" />
  }

  // 是否可以触发修稿（有草稿路径和章节信息时）
  const canRefine = !!(draftPath && /^(?:vela|doc):\/\/(?:draft|manuscript)\/[1-9]\d*$/.test(draftPath))

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-2xl mx-auto px-6 py-4">
        {/* 统计栏 */}
        <div className="flex items-center gap-4 mb-4 pb-3 border-b border-[var(--color-border)]">
          <h3 className="text-base font-bold text-[var(--color-text)]">{t('review.title')}</h3>
          <div className="flex items-center gap-3 text-xs ml-auto">
            {errorCount > 0 && (
              <span className="flex items-center gap-1 px-2 py-0.5 rounded bg-[rgba(var(--color-error-rgb),0.2)] text-[var(--color-error)]">
                <SemanticLabel name="error">{errorCount} {t('review.criticalCount')}</SemanticLabel>
              </span>
            )}
            {warningCount > 0 && (
              <span className="flex items-center gap-1 px-2 py-0.5 rounded bg-[rgba(var(--color-warning-rgb),0.2)] text-[var(--color-warning)]">
                <SemanticLabel name="warning">{warningCount} {t('review.suggestionCount')}</SemanticLabel>
              </span>
            )}
            <span className="flex items-center gap-1 px-2 py-0.5 rounded bg-[rgba(var(--color-success-rgb),0.2)] text-[var(--color-success)]">
              <SemanticLabel name="success">{passCount} {t('review.passedCount')}</SemanticLabel>
            </span>
            {/* 图例帮助按钮 */}
            <button
              className="flex items-center justify-center rounded-full hover:bg-[var(--color-hover)] transition-colors"
              style={{ width: 22, height: 22 }}
              onClick={() => setShowLegend(!showLegend)}
              title={t('tip.colorLegend')}
            >
              <HelpCircle size={14} style={{ color: 'var(--color-text-muted)' }} />
            </button>
          </div>
        </div>

        {/* 颜色图例说明 */}
        {showLegend && (
          <div
            className="mb-4 rounded-lg border p-3 text-xs space-y-2"
            style={{
              backgroundColor: 'var(--color-bg-elevated)',
              borderColor: 'var(--color-border)',
            }}
          >
            <div className="font-medium text-[var(--color-text)] mb-1.5">{t('review.colorLegend')}</div>
            {(['error', 'warning', 'pass'] as const).map(sev => {
              const meta = severityMeta[sev]
              return (
                <div key={sev} className="flex items-center gap-2">
                  <span className={cn(
                    'inline-flex items-center gap-1 px-2 py-0.5 rounded',
                    meta.bgClass, meta.colorClass
                  )}>
                    <SemanticLabel name={meta.icon}>{meta.label}</SemanticLabel>
                  </span>
                  <span style={{ color: 'var(--color-text-secondary)' }}>
                    — {meta.actionLabel}
                  </span>
                </div>
              )
            })}
          </div>
        )}

        {/* 总体评价（如有） */}
        {summary && (
          <div
            className="mb-4 px-4 py-3 rounded-lg border text-sm"
            style={{
              backgroundColor: 'var(--color-bg-elevated)',
              borderColor: 'var(--color-border)',
              color: 'var(--color-text)',
            }}
          >
            <span className="font-medium">{t('review.overallAssessment')}</span>
            <span style={{ color: 'var(--color-text-secondary)' }}>{summary}</span>
          </div>
        )}

        {/* 分类展示 */}
        {parseFailed ? (
          <div
            className="rounded-lg border p-4 text-sm"
            style={{
              borderColor: 'var(--color-error)',
              backgroundColor: 'rgba(var(--color-error-rgb), 0.08)',
            }}
            role="alert"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle size={16} className="text-[var(--color-error)] flex-shrink-0 mt-0.5" />
              <div>
                <div className="font-medium text-[var(--color-error)]">{t('review.parseFailed')}</div>
                <p className="mt-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                  {t('review.parseFailedHint')}
                </p>
              </div>
            </div>
          </div>
        ) : issues.length === 0 ? (
          <div className="text-center py-8 text-[var(--color-text-muted)] text-sm">
            <CheckCircle size={36} className="mx-auto mb-2 text-[var(--color-success)]" />
            {t('review.allPassed')}
          </div>
        ) : (
          <div className="space-y-4">
            {Array.from(categories.entries()).map(([category, items]) => (
              <div key={category}>
                <h4 className="text-sm font-semibold text-[var(--color-text)] mb-2 flex items-center gap-1.5">
                  <Info size={14} className="text-[var(--color-text-muted)]" />
                  {category}
                </h4>
                <div className="space-y-1.5 pl-1">
                  {items.map((item, i) => {
                    const meta = severityMeta[item.severity]
                    return (
                      <div
                        key={i}
                        className={cn(
                          'px-3 py-2 rounded-md border text-xs leading-relaxed',
                          meta.borderClass, meta.bgClass
                        )}
                      >
                        <div className="flex items-start gap-2">
                          <SeverityIcon severity={item.severity} />
                          <div className="flex-1 min-w-0">
                            <span className="text-[var(--color-text-secondary)]">{item.description}</span>
                            <span
                              className={cn('ml-2 text-micro opacity-70', meta.colorClass)}
                            >
                              [{meta.actionLabel}]
                            </span>
                          </div>
                        </div>
                        {/* 引用原文（如有） */}
                        {item.quote && (
                          <div
                            className="mt-1.5 ml-5 pl-2 text-micro italic"
                            style={{
                              borderLeft: '2px solid var(--color-border)',
                              color: 'var(--color-text-muted)',
                            }}
                          >
                            <Quote size={10} className="inline mr-1 opacity-60" />
                            {item.quote}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 原始文本折叠 —— 2026-09-28 走查：折叠头统一走 ui/Disclosure（箭头/hover 底色/扩点击区/
            次级色四要素）；此前手写 summary 是 text-xs+muted，与说明文字同款、看不出可点 */}
        <Disclosure label={t('review.rawText')} className="mt-6">
          <div className="text-xs text-[var(--color-text-secondary)] bg-[var(--color-sidebar)] rounded-md p-3 border border-[var(--color-border)]">
            <MarkdownContent content={reportText} document />
          </div>
        </Disclosure>

        {/* 🔧 根据审稿意见修稿 — 核心循环入口 */}
        {canRefine && (
          <div className="mt-6 pt-6 border-t border-[var(--color-border)] flex flex-col items-center">
            <Button
              variant="ai"
              className="px-8"
              onClick={() => { setUserRefinePrompt(''); setShowRefineDialog(true) }}
              disabled={processing}
            >
              <Sparkles size={14} className="mr-1" />
              {t('review.aiFixBtn')}
            </Button>
            <p className="text-micro text-center mt-3" style={{ color: 'var(--color-text-muted)' }}>
              {t('review.aiFixDesc')}
            </p>
          </div>
        )}
      </div>

      {/* 审稿修稿确认弹窗（线③ 第 3 条：复用 AIActionDialog 壳，删内联复制体） */}
      <AIActionDialog
        action={showRefineDialog ? 'refine' : null}
        refinePrompt={userRefinePrompt}
        reviewDims={{}}
        onClose={() => setShowRefineDialog(false)}
        onRefinePromptChange={setUserRefinePrompt}
        onReviewDimToggle={() => {}}
        onConfirm={doRefineFromReview}
        refineCopy={{
          titleKey: 'review.aiFixTitle',
          descKey: 'review.aiFixDesc2',
          scopeTitleKey: 'review.refineScope',
          scopeItems: ['review.refineScopeItem1', 'review.refineScopeItem2'],
          promptLabelKey: 'review.extraFixLabel',
          promptPlaceholderKey: 'review.extraFixPlaceholder',
          confirmTextKey: 'review.confirmPolish',
        }}
      />
    </div>
  )
}
