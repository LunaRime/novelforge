import { useState, useRef, useEffect } from 'react'
import { Sparkles, Hash, FileText } from 'lucide-react'
import { useTranslation } from '../../hooks/useTranslation'
import { NovelConfigRequestCancelled } from '../../core'
import { renderLog } from '../../services/render-logger'
import { confirm } from '../ui/Confirm'
import { DEFAULT_WORDS_PER_CHAPTER } from '../../shared/constants'
import { toast } from '../ui/Toast'
import {
  Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription,
} from '../ui/Dialog'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import MarkdownField from '../ui/MarkdownField'
import type { NovelConfig } from '../../shared/ipc-channels'

interface Props {
  isOpen: boolean
  onClose: () => void
  config: NovelConfig
  isConfigRunning: boolean
  hasModel(): boolean
  assertCurrent(): void
  onUpdateConfig(config: Partial<NovelConfig>): void
  onGenerate(idea: string, totalChapters: number, wordsPerChapter: number): Promise<void>
}

/** AI 生成配置对话框 — 用户输入脑洞，AI 自动生成所有配置字段 */
export default function GenerateConfigDialog({ isOpen, onClose, config, isConfigRunning, hasModel, assertCurrent, onUpdateConfig, onGenerate }: Props) {
  const { t } = useTranslation()
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const addLog = (level: 'info' | 'warn' | 'error', message: string) => renderLog(level, 'Generate:Config', message)
  const [idea, setIdea] = useState('')

  // 控制当外部 Confirm 弹窗显示时，阻止本 Dialog 因为"点击外部"而意外关闭
  const [confirming, setConfirming] = useState(false)

  // 直接从 Store 读取规模参数 — 单一数据源，无需 local state 镜像
  const totalChapters = config.totalChapters ?? 100
  const wordsPerChapter = config.wordsPerChapter ?? DEFAULT_WORDS_PER_CHAPTER
  const updateNovelConfig = (patch: Partial<NovelConfig>) => {
    try { assertCurrent(); onUpdateConfig(patch) }
    catch (error) { if (!(error instanceof NovelConfigRequestCancelled)) throw error }
  }

  /** 修改总章数：直接写 Store，允许清空（失焦时由 Input 组件全局兜底） */
  const handleTotalChaptersChange = (val: string) => {
    if (val === '') {
      updateNovelConfig({ totalChapters: '' as unknown as number })
      return
    }
    const n = parseInt(val, 10)
    if (isNaN(n)) return
    updateNovelConfig({ totalChapters: n })
  }

  /** 修改每章字数：直接写 Store，允许清空（失焦时由 Input 组件全局兜底） */
  const handleWordsPerChapterChange = (val: string) => {
    if (val === '') {
      updateNovelConfig({ wordsPerChapter: '' as unknown as number })
      return
    }
    const n = parseInt(val, 10)
    if (isNaN(n)) return
    updateNovelConfig({ wordsPerChapter: n })
  }

  const [isSubmitting, setIsSubmitting] = useState(false)
  const isSubmittingRef = useRef(false)

  const handleGenerate = async () => {
    if (!idea.trim() || isSubmittingRef.current) return
    if (!alive.current) return
    try { assertCurrent() }
    catch (error) {
      if (!(error instanceof NovelConfigRequestCancelled)) { addLog('error', String(error)); toast.error(String(error)) }
      return
    }
    if (!hasModel()) {
      addLog('error', '⚠️ ' + t('tip.configModelFirst'))
      return
    }
    // 线③ 第 2 条：配置生成运行中守卫（防重复启动）
    if (isConfigRunning) {
      addLog('warn', t('tip.configRunning'))
      return
    }

    isSubmittingRef.current = true
    setIsSubmitting(true)
    try {
      assertCurrent()
      // 检测已填写的核心字段，提示用户确认覆盖
      const cfg = config
      const filledFields: string[] = []
      if (cfg?.coreOutline?.trim()) filledFields.push(t('novelConfig.coreOutline'))
      if (cfg?.worldSetting?.trim()) filledFields.push(t('genConfig.worldSetting'))
      if (cfg?.goldenFinger?.trim()) filledFields.push(t('genConfig.goldenFinger'))
      if (cfg?.protagonistProfile?.trim()) filledFields.push(t('novelConfig.protagonist'))
      if (cfg?.globalGuidance?.trim()) filledFields.push(t('novelConfig.globalWriting'))
      if (cfg?.subGenre?.trim()) filledFields.push(t('novelConfig.subType'))

      if (filledFields.length > 0) {
        setConfirming(true)
        const fieldList = filledFields.map(f => `• ${f}`).join('\n')
        const ok = await confirm(
          t('genConfig.overwriteWarning') + '\n\n' + fieldList + '\n\n' + t('genConfig.confirmRegenerate'),
          { title: t('dialog.configExists'), confirmText: t('dialog.confirmOverwrite'), cancelText: t('action.cancel') }
        )
        if (!alive.current) return
        assertCurrent(); setConfirming(false)
        if (!ok) return
      }

      if (!alive.current) return
      assertCurrent()
      await onGenerate(idea, totalChapters || 100, wordsPerChapter || DEFAULT_WORDS_PER_CHAPTER)
      if (!alive.current) return
      assertCurrent()
      onClose()
      toast.info(t('genConfig.generating'))
      addLog('info', t('genConfig.generatingLog').replace('{totalChapters}', String(totalChapters)).replace('{wordsPerChapter}', String(wordsPerChapter)))
    } catch (error) {
      if (!alive.current || error instanceof NovelConfigRequestCancelled) return
      addLog('error', String(error)); toast.error(String(error))
    } finally {
      isSubmittingRef.current = false
      if (alive.current) { setIsSubmitting(false); setConfirming(false) }
    }
  }

  const handleOpenChange = (open: boolean) => {
    // 确认弹框期间不允许关闭
    if (!open && !confirming) onClose()
  }

  // 每次打开时预填当前项目的核心大纲
  const defaultIdea = config.coreOutline || ''

  return (
    <Dialog open={isOpen} onOpenChange={handleOpenChange}>
      <DialogContent preventOutsideClose 
        className="max-w-[520px]"
        onInteractOutside={e => {
          // 当全局 Confirm 弹窗弹出时，点击 Confirm （由于渲染在 Body）
          // 会被 Radix 误认为是 Interact Outside。因此此时屏蔽关闭事件
          if (confirming) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles size={16} className="text-[var(--color-accent)]" />
            {t('dialog.aiGenConfig')}
          </DialogTitle>
          <DialogDescription>
            {t('genConfig.dialogDesc')}
          </DialogDescription>
        </DialogHeader>

        <div className="px-5 py-4 space-y-4">
          {/* 规模参数（联动小说配置）*/}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {/* 标题行：左侧「规模参数」，右侧「全书约 x 字」 */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--color-text-muted)',
                }}
              >
                {t('genConfig.scale')}
              </span>
              <span style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
                {t('genConfig.totalWords')}{' '}
                <strong style={{ color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  {((Number(totalChapters) || 0) * (Number(wordsPerChapter) || 0)).toLocaleString()}
                </strong>{' '}
                {t('unit.chars')}
              </span>
            </div>

            {/* 两列输入框 */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              {/* 总章数 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label
                  style={{
                    fontSize: 11,
                    color: 'var(--color-text-muted)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  <Hash size={11} />
                  {t('genConfig.totalChapters')}
                </label>
              <Input
                  type="number"
                  min={1}
                  max={10000}
                  value={totalChapters}
                  onChange={e => handleTotalChaptersChange(e.target.value)}
                  onBlur={() => {
                    if (!totalChapters || totalChapters < 1) {
                      updateNovelConfig({ totalChapters: 100 })
                    }
                  }}
                />
              </div>

              {/* 每章字数 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label
                  style={{
                    fontSize: 11,
                    color: 'var(--color-text-muted)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  <FileText size={11} />
                  {t('genConfig.wordsPerChapter')}
                </label>
                <Input
                  type="number"
                  min={100}
                  max={20000}
                  step={100}
                  value={wordsPerChapter}
                  onChange={e => handleWordsPerChapterChange(e.target.value)}
                  onBlur={() => {
                    if (!wordsPerChapter || wordsPerChapter < 100) {
                      updateNovelConfig({ wordsPerChapter: DEFAULT_WORDS_PER_CHAPTER })
                    }
                  }}
                />
              </div>
            </div>
          </div>

          {/* 创作脑洞输入框 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--color-text-muted)',
              }}
            >
              {t('genConfig.prompt')}
            </label>
            <MarkdownField compact startInEdit
              autoFocus
              rows={5}
              placeholder={defaultIdea || t('genConfig.promptPlaceholder')}
              value={idea}
              onChange={e => setIdea(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) handleGenerate()
              }}
            />
          </div>

          <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
            {t('genConfig.promptTip')}
          </p>
        </div>

        <DialogFooter className="sm:justify-between items-center">
          <span className="text-xs text-[var(--color-text-muted)] mt-2 sm:mt-0">
            {t('genConfig.autoFillFooter')}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={onClose}>{t('action.cancel')}</Button>
            <Button
              variant="ai"
              size="lg"
              onClick={handleGenerate}
              disabled={!idea.trim() || isSubmitting || isConfigRunning}
            >
              <><Sparkles size={13} /> {t('genConfig.btn')}</>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
