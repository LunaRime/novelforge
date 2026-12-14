import { useState, useEffect, useCallback } from 'react'
import { formatText, getCurrentLocale, type TextKey } from '../../shared/locale'
import { History, RotateCcw, ArrowLeftRight, AlertCircle, Camera } from 'lucide-react'
import { Spinner } from '../ui/Spinner'
import { useEditorStore } from '../../stores/editor-store'
import { useProjectStore } from '../../stores/project-store'
import { Button } from '../ui/Button'
import { cn } from '../../lib/utils'
import { useTranslation } from '../../hooks/useTranslation'
import {
  getChapters, getChapterVersions, getVersionContent, getChapterLatestContent, revertToVersion,
  getChapterSnapshots, createChapterSnapshot, getSnapshotContent, getChapterLatestDraft,
  getDraftBranches, createDraftBranch, mergeDraftBranch, archiveDraftBranch, getDraftFullById,
  type VersionRecord, type SnapshotRecord, type DraftBranchRecord,
} from '../../services/version-service'
import { toast } from '../ui/Toast'

/** 章节元数据 */
interface ChapterMeta {
  id: string
  chapter_number: number
  title: string
  status: string
}

/** 版本历史面板 — 查看章节版本并与当前内容对比 */
export default function VersionHistory() {
  const { t } = useTranslation()
  const currentProject = useProjectStore(s => s.currentProject)
  const [chapters, setChapters] = useState<ChapterMeta[]>([])
  const [selectedChapter, setSelectedChapter] = useState<string | null>(null)
  const [versions, setVersions] = useState<VersionRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [versionsFailed, setVersionsFailed] = useState(false)
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>([])
  const [branches, setBranches] = useState<DraftBranchRecord[]>([])

  const loadChapters = useCallback(async () => {
    if (!currentProject) return
    setLoading(true)
    try {
      const dbChapters = await getChapters()
      setChapters(dbChapters.map(c => ({
        id: c.chapter_id,
        chapter_number: c.chapter_number,
        title: c.file_name,
        status: c.status || 'draft',
      })))
      setLoadFailed(false)
    } catch (e) { console.warn('[VersionHistory] 加载章节列表失败:', e); setChapters([]); setLoadFailed(true) }
    setLoading(false)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject?.id, getChapters])

  // 加载章节列表
  useEffect(() => {
    let mounted = true
    Promise.resolve().then(() => { if (mounted) loadChapters() })
    return () => { mounted = false }
  }, [currentProject?.id, loadChapters])

  // 加载版本列表
  const loadVersions = async (chapterId: string) => {
    try {
      const chapterNumber = parseInt(chapterId, 10)
      const [vers, snaps, brs] = await Promise.all([
        getChapterVersions(chapterId),
        getChapterSnapshots(chapterNumber),
        getDraftBranches(chapterNumber),
      ])
      setVersions(vers)
      setSnapshots(snaps)
      setBranches(brs)
      setVersionsFailed(false)
    } catch (e) { console.warn('[VersionHistory] 加载版本列表失败:', e); setVersions([]); setVersionsFailed(true) }
  }

  useEffect(() => {
    if (!selectedChapter) return
    let mounted = true
    Promise.resolve().then(() => { if (mounted) loadVersions(selectedChapter) })
    return () => { mounted = false }
  }, [selectedChapter])

  /** 查看版本内容（Diff 对比） */
  const handleDiff = async (versionId: number, versionLabel: string) => {
    if (!currentProject || !selectedChapter) return

    const oldContent = await getVersionContent(versionId)
    if (!oldContent) return

    const chapter = chapters.find((c) => c.id === selectedChapter)
    if (!chapter) return

    // 必须用真实 draft id 构造 vela://draft/{id}：`ch{n}` 解析不出 id，合并「完成」会静默不写库
    const latest = await getChapterLatestDraft(chapter.chapter_number)
    if (!latest) {
      toast.error(t('version.noDraft'))
      return
    }
    const currentContent = latest.content

    useEditorStore.getState().openFile({
      id: `diff-version-${versionId}`,
      name: formatText('version.vsCurrent', { version: versionLabel }),
      type: 'diff',
      originalContent: oldContent,
      content: currentContent,
      filePath: `vela://draft/${latest.id}`,
      chapterNumber: chapter.chapter_number,
    })
  }

  /** 回退到历史版本 */
  const handleRevert = async (versionId: number) => {
    if (!currentProject || !selectedChapter) return

    const content = await getVersionContent(versionId)
    if (!content) return

    const chapter = chapters.find((c) => c.id === selectedChapter)
    if (!chapter) return

    await revertToVersion(chapter.chapter_number, content)

    // 重新加载版本列表以显示新生成的回滚草稿
    await loadVersions(selectedChapter)
  }

  /** 手动快照：写入 draft_snapshots，不创建/覆盖 draft */
  const handleSnapshot = async () => {
    if (!selectedChapter) return
    const chapter = chapters.find((c) => c.id === selectedChapter)
    if (!chapter) return
    try {
      const current = await getChapterLatestDraft(chapter.chapter_number)
      if (!current) throw new Error(t('version.noContent'))
      const defaultName = `${t('version.snapshot')} ${new Date().toLocaleString(getCurrentLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`
      const label = window.prompt(t('version.snapshotName'), defaultName)
      if (label === null) return
      const ok = await createChapterSnapshot({
        chapterNumber: chapter.chapter_number,
        draftId: current.id,
        label: label.trim() || defaultName,
        kind: 'manual',
        content: current.content,
        contentHash: current.contentHash,
        wordCount: current.wordCount,
        createdBy: 'user',
      })
      if (!ok) throw new Error('snapshot-create failed')
      await loadVersions(selectedChapter)
      toast.success(t('version.snapshotCreated'))
    } catch (e) {
      toast.error(formatText('version.snapshotFailed', { error: String(e) }))
    }
  }

  const handleSnapshotDiff = async (snap: SnapshotRecord) => {
    if (!selectedChapter) return
    const chapter = chapters.find((c) => c.id === selectedChapter)
    if (!chapter) return
    const oldContent = await getSnapshotContent(snap.id)
    if (!oldContent) return
    const current = await getChapterLatestContent(chapter.chapter_number)
    useEditorStore.getState().openFile({
      id: `diff-snapshot-${snap.id}`,
      name: formatText('version.snapshotVsCurrent', { label: snap.label || t('version.snapshot') }),
      type: 'diff',
      originalContent: oldContent,
      content: current,
      filePath: `vela://draft/ch${chapter.chapter_number}`,
    })
  }

  const openDraftById = async (draftId: number, name: string) => {
    const full = await getDraftFullById(draftId)
    if (!full) return
    useEditorStore.getState().openFile({
      id: 'vela://draft/' + draftId,
      name,
      type: 'chapter',
      filePath: 'vela://draft/' + draftId,
      content: full.content,
    })
  }

  const handleBranchCreate = async () => {
    if (!selectedChapter) return
    const chapter = chapters.find((c) => c.id === selectedChapter)
    if (!chapter) return
    const name = window.prompt(t('branch.namePrompt'), t('branch.defaultName').replace('{n}', String(branches.length + 1)))
    if (!name?.trim()) return
    const current = await getChapterLatestDraft(chapter.chapter_number)
    const created = await createDraftBranch(chapter.chapter_number, name.trim(), current?.id)
    if (!created) {
      toast.error(t('branch.createFailed'))
      return
    }
    await loadVersions(selectedChapter)
    await openDraftById(created.draftId, t('chapter.label').replace('{n}', String(chapter.chapter_number)) + ' · ' + created.branch.name)
  }

  const handleBranchSwitch = async (branch: DraftBranchRecord) => {
    if (!branch.headDraftId) return
    await openDraftById(branch.headDraftId, t('chapter.label').replace('{n}', String(branch.chapterNumber)) + ' · ' + branch.name)
  }

  const handleBranchMerge = async (branch: DraftBranchRecord) => {
    const merged = await mergeDraftBranch(branch.id)
    if (!merged) {
      toast.error(t('branch.mergeFailed'))
      return
    }
    if (selectedChapter) await loadVersions(selectedChapter)
    await openDraftById(merged.draftId, formatText('branch.mergedName', { name: branch.name }))
    toast.success(t('branch.merged'))
  }

  const handleBranchArchive = async (branch: DraftBranchRecord) => {
    const ok = await archiveDraftBranch(branch.id)
    if (ok && selectedChapter) await loadVersions(selectedChapter)
  }

  const handleSnapshotRestore = async (snap: SnapshotRecord) => {
    if (!selectedChapter) return
    const chapter = chapters.find((c) => c.id === selectedChapter)
    if (!chapter) return
    const content = await getSnapshotContent(snap.id)
    if (!content) return
    await revertToVersion(chapter.chapter_number, content)
    await loadVersions(selectedChapter)
  }

  const TYPE_LABELS: Record<string, string> = {
    draft: t('version.draft'), refined: t('version.refined'), reviewed: t('version.reviewed'), final: t('version.final'),
  }

  const TYPE_COLORS: Record<string, string> = {
    draft: 'bg-[rgba(var(--color-info-rgb),0.2)] text-[var(--color-info)]',
    refined: 'bg-[rgba(var(--color-warning-rgb),0.2)] text-[var(--color-warning)]',
    reviewed: 'bg-purple-500/20 text-purple-400',
    final: 'bg-[rgba(var(--color-success-rgb),0.2)] text-[var(--color-success)]',
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full gap-2 text-[var(--color-text-muted)]">
        <Spinner size={16}  /> {t('status.loading')}
      </div>
    )
  }

  return (
    <div className="h-full flex overflow-hidden">
      {/* 左侧章节列表 */}
      <div className="flex flex-col flex-shrink-0 w-[200px] border-r border-[var(--color-border)] bg-[var(--color-sidebar)]">
        <div className="flex items-center px-3 h-9 flex-shrink-0 border-b border-[var(--color-border)]">
          <span className="text-xs font-medium text-[var(--color-text)]">
            <History size={13} className="inline mr-1" />
            {t('version.chapterList')}
          </span>
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => void handleSnapshot()}
            disabled={!selectedChapter}
            title={t('version.snapshot')}
            className="flex items-center justify-center rounded hover:bg-[var(--color-hover)] disabled:opacity-40"
            style={{ width: 28, height: 28, color: 'var(--color-text-muted)', cursor: selectedChapter ? 'pointer' : 'not-allowed' }}
          >
            <Camera size={13} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-1">
          {loadFailed ? (
            /* 错误态与空态必须分开：失败渲染成「暂无章节数据」会让用户以为本来就没有 */
            <div className="flex flex-col items-center gap-1.5 py-4 text-xs text-[var(--color-text-muted)]">
              <AlertCircle size={16} style={{ color: 'var(--color-error)' }} />
              <span>{t('common.loadFailed')}</span>
              <Button variant="outline" size="sm" onClick={() => void loadChapters()}>
                {t('action.retry')}
              </Button>
            </div>
          ) : chapters.length === 0 ? (
            <div className="text-center text-xs text-[var(--color-text-muted)] py-4">
              {t('version.noChapters')}
            </div>
          ) : (
            chapters.map((ch) => (
              <div
                key={ch.id}
                className={cn(
                  'px-2.5 py-1.5 rounded-md text-xs cursor-pointer mb-0.5 transition-colors',
                  selectedChapter === ch.id
                    ? 'bg-[var(--color-active)] text-[var(--color-text)]'
                    : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-hover)]'
                )}
                onClick={() => setSelectedChapter(ch.id)}
              >
                <span className="font-mono text-micro opacity-50 mr-1">
                  {ch.chapter_number}
                </span>
                {ch.title || t('chapter.unnamed')}
              </div>
            ))
          )}
        </div>
      </div>

      {/* 右侧版本列表 */}
      <div className="flex-1 overflow-y-auto">
        {selectedChapter ? (
          <div className="max-w-xl mx-auto px-6 py-4">
            <h3 className="text-sm font-bold text-[var(--color-text)] mb-3">
              {t('version.history')}
            </h3>
            <div className="mb-4">
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-micro font-semibold" style={{ color: 'var(--color-text-secondary)' }}>
                  {t('branch.title')}
                </h4>
                <Button variant="outline" size="sm" onClick={() => void handleBranchCreate()}>
                  <Camera size={12} /> {t('branch.create')}
                </Button>
              </div>
              {branches.length === 0 ? (
                <div className="text-micro" style={{ color: 'var(--color-text-muted)' }}>{t('branch.empty')}</div>
              ) : (
                <div className="space-y-2">
                  {branches.map((branch) => (
                    <div key={branch.id} className="flex items-center justify-between px-3 py-2 rounded-md border border-[var(--color-border)]">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-micro px-1.5 py-0.5 rounded" style={{ backgroundColor: 'var(--color-hover)', color: branch.status === 'active' ? 'var(--color-accent)' : 'var(--color-text-muted)' }}>
                          {t(('branch.status.' + branch.status) as TextKey)}
                        </span>
                        <span className="text-xs truncate" style={{ color: 'var(--color-text)' }}>{branch.name}</span>
                      </div>
                      {branch.status === 'active' && (
                        <div className="flex items-center gap-1 flex-shrink-0">
                          <Button variant="outline" size="sm" onClick={() => void handleBranchSwitch(branch)}>
                            {t('branch.switch')}
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => void handleBranchMerge(branch)}>
                            {t('branch.merge')}
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => void handleBranchArchive(branch)}>
                            {t('branch.archive')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {snapshots.length > 0 && (
              <div className="mb-4">
                <h4 className="text-micro font-semibold mb-2" style={{ color: 'var(--color-text-secondary)' }}>
                  {t('version.snapshots')}
                </h4>
                <div className="space-y-2">
                  {snapshots.map((snap) => (
                    <div
                      key={snap.id}
                      className="flex items-center justify-between px-3 py-2 rounded-md border border-[var(--color-border)]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-micro px-1.5 py-0.5 rounded" style={{ backgroundColor: 'var(--color-hover)', color: 'var(--color-text-muted)' }}>
                          {t(('version.snapshotKind.' + snap.kind) as TextKey)}
                        </span>
                        <span className="text-xs truncate" style={{ color: 'var(--color-text)' }}>
                          {snap.label || t('version.snapshot')}
                        </span>
                        <span className="text-micro tabular-nums" style={{ color: 'var(--color-text-muted)' }}>
                          {snap.wordCount} {t('unit.chars')}
                        </span>
                        <span className="text-micro" style={{ color: 'var(--color-text-muted)' }}>
                          {new Date(snap.createdAt).toLocaleString(getCurrentLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <Button variant="outline" size="sm" onClick={() => void handleSnapshotDiff(snap)}>
                          <ArrowLeftRight size={12} /> {t('action.compare')}
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => void handleSnapshotRestore(snap)}>
                          <RotateCcw size={12} /> {t('version.restoreSnapshot')}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {versionsFailed ? (
              /* 错误态与空态必须分开：失败渲染成「无版本记录」会让用户以为本来就没有 */
              <div className="flex flex-col items-center gap-2 py-8 text-xs text-[var(--color-text-muted)]">
                <AlertCircle size={16} style={{ color: 'var(--color-error)' }} />
                <span>{t('common.loadFailed')}</span>
                <Button variant="outline" size="sm" onClick={() => void loadVersions(selectedChapter)}>
                  {t('action.retry')}
                </Button>
              </div>
            ) : versions.length === 0 ? (
              <div className="text-center text-xs text-[var(--color-text-muted)] py-8">
                {t('version.noRecords')}
              </div>
            ) : (
              <div className="space-y-2">
                {versions.map((ver) => (
                  <div
                    key={ver.id}
                    className="flex items-center justify-between px-3 py-2.5 rounded-md border border-[var(--color-border)] hover:bg-[var(--color-hover)] transition-colors"
                  >
                    <div className="flex items-center gap-2">
                      <span className={cn(
                        'text-micro px-1.5 py-0.5 rounded font-medium',
                        TYPE_COLORS[ver.type] || 'bg-[var(--color-hover)]'
                      )}>
                        {TYPE_LABELS[ver.type] || ver.type}
                      </span>
                      <span className="text-xs text-[var(--color-text)]">
                        v{ver.version}
                      </span>
                      <span className="text-micro text-[var(--color-text-muted)]">
                        {ver.word_count} {t('unit.chars')}
                      </span>
                      <span className="text-micro text-[var(--color-text-muted)]">
                        {new Date(ver.created_at).toLocaleString(getCurrentLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="outline" size="sm"
                        onClick={() => handleDiff(ver.id, `v${ver.version} ${TYPE_LABELS[ver.type] || ''}`)}
                        title={t('version.compareWithCurrent')}
                      >
                        <ArrowLeftRight size={12} /> {t('action.compare')}
                      </Button>
                      <Button
                        variant="outline" size="sm"
                        onClick={() => handleRevert(ver.id)}
                        title={t('version.rollbackTo')}
                      >
                        <RotateCcw size={12} /> {t('action.rollback')}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center h-full gap-3 opacity-30">
            <History size={36} />
            <span className="text-sm">{t('version.selectChapter')}</span>
          </div>
        )}
      </div>
    </div>
  )
}
