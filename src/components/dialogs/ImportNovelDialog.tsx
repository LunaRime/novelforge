import { useState, useCallback } from 'react'
import { FileUp, FolderOpen, BookOpen, Zap, Clock, AlertTriangle } from 'lucide-react'
import { Spinner } from '../ui/Spinner'
import { useProjectStore } from '../../stores/project-store'
import { startWorkflow } from '../../services/workflows/start-workflow'
import { toast } from '../ui/Toast'
import { t } from '../../shared/locale'
import { ipc } from '../../services/ipc-client'
import { estimateImportCost } from '../../services/workflows/import-workflow'
import type { ImportedChapter } from '../../services/workflows/commands/import-novel.command'
import {
  Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription,
} from '../ui/Dialog'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Label } from '../ui/Label'

interface ImportNovelDialogProps {
  open: boolean
  onClose: () => void
  sourceChapters?: ImportedChapter[]
}

/** 导入小说向导对话框 */
export default function ImportNovelDialog({ open, onClose, sourceChapters }: ImportNovelDialogProps) {
  const createProject = useProjectStore((s) => s.createProject)

  // 表单状态
  const [name, setName] = useState('')
  const [savePath, setSavePath] = useState('')
  const [selectedFiles, setSelectedFiles] = useState<string[]>([])

  // 拆章结果
  const [chapters, setChapters] = useState<ImportedChapter[]>(sourceChapters ?? [])
  const [totalWords, setTotalWords] = useState(() => sourceChapters?.reduce((n, row) => n + row.wordCount, 0) ?? 0)
  const [splitting, setSplitting] = useState(false)
  const [splitDone, setSplitDone] = useState(!!sourceChapters)
  const [splitError, setSplitError] = useState('')

  // 导入流程
  const [importing, setImporting] = useState(false)

  /** 选择文件 */
  const handleSelectFiles = useCallback(async () => {
    const files = await ipc.invoke('dialog:select-novel-files')
    if (!files || files.length === 0) return

    setSelectedFiles(files)
    setSplitDone(false)
    setSplitError('')
    setChapters([])

    // 自动推断项目名称（取第一个文件名去掉后缀，兼容 Windows 反斜杠路径）
    if (!name.trim()) {
      const firstFile = files[0]
      const baseName = firstFile.split(/[\\/]/).pop()?.replace(/\.(txt|md|text)$/i, '') || t('import.title')
      setName(baseName)
    }

    // 自动拆章预览
    setSplitting(true)
    try {
      const result = await ipc.invoke('import:split-chapters', files)
      if (result.success) {
        setChapters(result.chapters)
        setTotalWords(result.totalWords)
        setSplitDone(true)
      } else {
        setSplitError(result.error || t('import.chapterSplitFailed'))
      }
    } catch (e) {
      setSplitError(String(e))
    } finally {
      setSplitting(false)
    }
  }, [name])

  /** 选择保存路径 */
  const handleSelectFolder = useCallback(async () => {
    const selected = await ipc.invoke('dialog:select-folder')
    if (selected) setSavePath(selected)
  }, [])

  /** 执行导入 */
  const handleImport = useCallback(async () => {
    if (!name.trim() || !savePath.trim() || chapters.length === 0) return

    setImporting(true)
    try {
      // 1. 创建项目骨架
      const success = await createProject({
        name: name.trim(),
        path: savePath.trim(),
        genre: '',
        targetAudience: '',
      })

      if (!success) {
        setImporting(false)
        return
      }

      // 2. 启动导入工作流
      const project = useProjectStore.getState().currentProject
      const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '')
      const expectedPath = normalize(savePath.trim()) + '/' + name.trim()
      if (!project || normalize(project.path) !== expectedPath) throw new Error(t('error.noProject'))
      await startWorkflow({ workflow: 'import_novel', chapters }) // 适配器保留步进模式

      onClose()
    } catch (e) {
      console.error('[ImportNovel]', t('import.importFailed') + ':', e)
      toast.error(t('import.importFailed') + ': ' + String(e))
    } finally {
      setImporting(false)
    }
  }, [name, savePath, chapters, createProject, onClose])

  // 成本预估
  const costEstimate = splitDone && chapters.length > 0
    ? estimateImportCost(totalWords, chapters.length)
    : null

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent preventOutsideClose className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileUp size={16} className="text-[var(--color-accent)]" />
            {t('import.title')}
          </DialogTitle>
          <DialogDescription>{t('import.title')} — {t('import.chapterPreview')}</DialogDescription>
        </DialogHeader>

        <div className="px-5 py-4 space-y-4 max-h-[60vh] overflow-y-auto">
          {/* 来源架已由主进程核对作品和章号，沿用成本预览与新项目确认。 */}
          {!sourceChapters && <div>
            <Label>{t('project.selectNovelFiles')}</Label>
            <div className="flex gap-2">
              <div
                className="flex-1 flex items-center gap-2 px-3 py-2 rounded-lg text-xs truncate"
                style={{
                  backgroundColor: 'var(--color-panel)',
                  border: '1px solid var(--color-border)',
                  color: selectedFiles.length > 0 ? 'var(--color-text)' : 'var(--color-text-muted)',
                }}
              >
                <BookOpen size={14} style={{ flexShrink: 0 }} />
                {selectedFiles.length > 0
                  ? `${selectedFiles.length} ${t('form.filesSelected')}`
                  : t('import.supportFormat')}
              </div>
              <Button variant="outline" onClick={handleSelectFiles} disabled={splitting}>
                <FolderOpen size={14} />
                {t('action.select')}
              </Button>
            </div>
          </div>}

          {/* ===== 拆章预览 ===== */}
          {splitting && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs"
              style={{ backgroundColor: 'var(--color-hover)', color: 'var(--color-text-secondary)' }}>
              <Spinner size={12} />
              {t('project.analyzingChapters')}
            </div>
          )}

          {splitError && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs"
              style={{ backgroundColor: 'rgba(var(--color-error-rgb), 0.08)', color: 'var(--color-error)' }}>
              <AlertTriangle size={14} />
              {splitError}
            </div>
          )}

          {splitDone && chapters.length > 0 && (
            <div className="rounded-lg overflow-hidden"
              style={{ border: '1px solid var(--color-border)' }}>
              {/* 统计头 */}
              <div className="flex items-center gap-4 px-3 py-2"
                style={{ backgroundColor: 'var(--color-hover)' }}>
                <span className="text-xs font-medium" style={{ color: 'var(--color-text)' }}>
                  {t('project.total')} {chapters.length} {t('unit.chapters')}
                </span>
                <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                  {totalWords.toLocaleString()} {t('unit.chars')}
                </span>
                <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                  {t('import.avgChars')} {Math.round(totalWords / chapters.length).toLocaleString()} {t('unit.chars')}/{t('unit.chapters')}
                </span>
              </div>
              {/* 章节列表（最多显示 8 行 + 省略） */}
              <div className="px-3 py-2 space-y-1" style={{ maxHeight: '160px', overflowY: 'auto' }}>
                {chapters.slice(0, 8).map((ch) => (
                  <div key={ch.number} className="flex items-center justify-between text-xs">
                    <span style={{ color: 'var(--color-text-secondary)' }}>
                      {t('import.chapterLabel').replace('{n}', String(ch.number)).replace('{title}', ch.title)}
                    </span>
                    <span style={{ color: 'var(--color-text-muted)' }}>
                      {ch.wordCount.toLocaleString()} {t('unit.chars')}
                    </span>
                  </div>
                ))}
                {chapters.length > 8 && (
                  <div className="text-xs text-center py-1" style={{ color: 'var(--color-text-muted)' }}>
                    ··· {t('import.moreChapters')} {chapters.length - 8} {t('unit.chapters')} ···
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ===== 项目信息 ===== */}
          <div>
            <Label>{t('import.workName')}</Label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('import.projectNameAfter')}
            />
          </div>

          <div>
            <Label>{t('import.saveLocation')}</Label>
            <div className="flex gap-2">
              <Input
                value={savePath}
                onChange={(e) => setSavePath(e.target.value)}
                placeholder={t('project.saveLocationPlaceholder')}
                className="flex-1"
              />
              <Button variant="outline" onClick={handleSelectFolder}>
                <FolderOpen size={14} />
                {t('action.select')}
              </Button>
            </div>
          </div>

          {/* ===== Token 预估 ===== */}
          {costEstimate && (
            <div className="rounded-lg px-3 py-2.5 space-y-1.5"
              style={{
                backgroundColor: 'rgba(var(--color-accent-rgb), 0.06)',
                border: '1px solid rgba(var(--color-accent-rgb), 0.15)',
              }}>
              <div className="flex items-center gap-1.5">
                <Zap size={13} style={{ color: 'var(--color-accent)' }} />
                <span className="text-xs font-medium" style={{ color: 'var(--color-text)' }}>
                  {t('import.costEstimate')}
                </span>
              </div>
              <div className="text-xs space-y-0.5" style={{ color: 'var(--color-text-muted)' }}>
                {costEstimate.breakdown.split('\n').map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
              <div className="flex items-center gap-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                <Clock size={11} />
                {t('import.estimatedTime')} ~{costEstimate.estimatedMinutes} {t('import.minutes')}
              </div>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>{t('action.cancel')}</Button>
          <Button
            onClick={handleImport}
            disabled={importing || !name.trim() || !savePath.trim() || chapters.length === 0}
          >
            <FileUp size={14} />
            {importing ? t('import.importing') : `${t('import.startImport')}（${chapters.length} ${t('unit.chapters')}）`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
