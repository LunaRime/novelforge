import { handleSaveShortcut, useSaveShortcutTitle } from '../../lib/save-shortcut'
import { SemanticLabel } from '../ui/SemanticLabel'
import { characterRoles, characterTier } from './character-labels'
import { FeatureSplit } from '../ui/FeatureSplit'
import MenuRow from '../ui/MenuRow'
import { useState, useRef, useMemo, useEffect, useId } from 'react'
import { Drama, Save, Trash2, Users, Network, Link2, X, MessagesSquare, BookmarkPlus, FileInput, Sparkles, GitMerge, MoreHorizontal, Activity, BookOpen, ArrowRight } from 'lucide-react'
import { useProjectStore } from '../../stores/project-store'
import { useLayoutStore } from '../../stores/layout-store'
import { confirm } from '../ui/Confirm'
import { toast } from '../ui/Toast'
import { renderLog } from '../../services/render-logger'
import { openTavernTab } from '../../services/open-tavern'
import {
  useCharacterStore,
  EMPTY_STATE,
  type CharacterCard,
  type CharacterCurrentState,
  type CharacterView,
} from '../../stores/character-store'
import { findPairsForCharacter, type DuplicatePair, type DuplicateReason } from '../../services/character-duplicates'
import { parseAliases } from '../../services/character-normalize'
import RelationshipGraph from './RelationshipGraph'
import CharacterBacklinks from './CharacterBacklinks'
import { CharacterChapterLink } from './CharacterChapterLink'
import { readAppearanceChapters, relationLabels, useCharacterChapterDrafts } from './character-links'
import { EmptyState as BaseEmptyState } from '../ui/EmptyState'
import { Button } from '../ui/Button'
import { CreateIcon } from '../ui/ActionIcons'
import { Input } from '../ui/Input'
import MarkdownField from '../ui/MarkdownField'
import { Label } from '../ui/Label'
import { Disclosure } from '../ui/Disclosure'
import { Select, SelectTrigger, SelectContent, SelectItem, SelectValue } from '../ui/Select'
import { ViewTabs } from '../ui/ChoiceControls'
import { PopoverSurface } from '../ui/PopoverSurface'
import { MenuItem } from '../ui/MenuItem'
import { useOutsideClick } from '../../hooks/useOutsideClick'
import { useEscapeKey } from '../../hooks/useEscapeKey'
import { useTranslation } from '../../hooks/useTranslation'
import { useWorkflowCompletion } from '../../hooks/useWorkflowCompletion'
import { runCharacterArchive } from '../../services/workflows/character-archive-workflow'
import type { TextKey } from '../../shared/locale'
import { captureCharacterSource, CharacterEditCancelled, isCharacterSourceCurrent, refreshCharacterMergeProjections } from '../../services/characters/character-edits-adapter'
import { listCharacterTemplates, readCharacterTemplate, saveCharacterTemplate } from '../../services/characters/character-template-adapter'
import { CharacterIntentSummary } from './CharacterPlanningFields'
import StoryMemoryLedgerPanel from '../panels/sidebar/StoryMemoryLedgerPanel'
import './character-workspace.css'

/**
 * 角色卡编辑器。角色侧栏可见时使用其名单，其他布局提供就地选择。
 */
export default function CharacterEditor() {
  const { t, locale } = useTranslation()
  const saveTitle = useSaveShortcutTitle()
  const currentProject = useProjectStore(s => s.currentProject)
  const projectSession = useProjectStore(s => s.projectSession)
  const sidebarOwnsRoster = useLayoutStore(s =>
    s.sidebarView === 'characters' && !s.focusMode && s.sidebarOpen)
  const characters = useCharacterStore(s => s.characters)
  const selectedName = useCharacterStore(s => s.selectedName)
  const saving = useCharacterStore(s => s.saving)
  const mergingSelected = useCharacterStore(s => s.selectedName !== null && s.mergingNames.includes(s.selectedName))
  const updateField = useCharacterStore(s => s.updateField)
  const deleteCharacter = useCharacterStore(s => s.deleteCharacter)
  const saveAll = useCharacterStore(s => s.saveAll)
  const dirty = useCharacterStore(s => s.dirty)
  const viewMode = useCharacterStore(s => s.view)
  const setViewMode = useCharacterStore(s => s.setView)
  const [listFor, setListFor] = useState<string | null>()

  /** 「更多」菜单开关（低频操作：生成档案 / 试演 / 模板 / 删除） */
  const [menuOpen, setMenuOpen] = useState(false)
  const menuAnchorRef = useRef<HTMLDivElement>(null)
  useOutsideClick(menuAnchorRef, () => setMenuOpen(false), menuOpen)
  useEscapeKey(() => setMenuOpen(false), menuOpen)

  // 数据由 ProjectService 统一加载，组件只消费 store 数据

  const selectedCard = characters.find((c) => c.name === selectedName) || null
  const selection = useRef({ version: 0 })
  useEffect(() => {
    const session = selection.current
    const unsubscribe = useCharacterStore.subscribe((next, previous) => {
      if (next.selectedName !== previous.selectedName
        || next.characters.find(card => card.name === next.selectedName)
          !== previous.characters.find(card => card.name === previous.selectedName)) {
        session.version++
      }
    })
    return () => {
      unsubscribe()
      session.version++
    }
  }, [])

  const guardSelection = () => {
    const source = captureCharacterSource()
    const session = selection.current
    const version = session.version
    return () => source !== null && isCharacterSourceCurrent(source) && version === session.version
  }

  // P2-4：新角色（默认名）自动聚焦名字输入框，引导立即改名
  const nameInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (selectedCard && selectedCard.name === t('character.defaultName')) {
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅角色切换/新建时触发
  }, [selectedCard?.name])

  // tags 存储为 JSON 数组字符串（角色列表按 JSON.parse 消费，v7 语义）；
  // 编辑器显示分隔文本，保存时转回 JSON 数组——两端格式统一
  // #34 块 D：分隔符跟随 locale（zh 顿号 / 其他逗号——此前恒顿号，英文界面输入被回写顿号）
  const tagSeparator = locale === 'zh-CN' ? '、' : ', '
  const tagsDisplay = (() => {
    const raw = selectedCard?.tags || ''
    if (!raw) return ''
    try {
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? arr.join(tagSeparator) : raw
    } catch {
      return raw // 旧数据纯文本，原样显示
    }
  })()

  const onTagsChange = (value: string) => {
    if (!selectedCard) return
    const tags = value
      .split(/[，,、；;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    // #34 块 D：超过 8 个给出提示（此前静默截断，第 9 个标签无声消失）
    if (tags.length > 8) toast.warning(t('character.tagsLimit'))
    updateField(selectedCard.name, 'tags', tags.length > 0 ? JSON.stringify(tags.slice(0, 8)) : '')
  }

  // P0-1：别名注册表手动编辑（昵称/称号——写稿/定稿/档案提取的匹配形态；
  // 存 JSON 数组字符串，显示用分隔符文本，与 tags 同模式）
  const aliasesDisplay = parseAliases(selectedCard?.aliases).join(tagSeparator)
  const onAliasesChange = (value: string) => {
    if (!selectedCard) return
    const aliases = value
      .split(/[，,、；;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    updateField(selectedCard.name, 'aliases', aliases.length > 0 ? JSON.stringify(aliases) : '[]')
  }

  const handleDelete = async () => {
    if (!selectedCard || !currentProject) return
    const source = captureCharacterSource()
    if (!source || source.path !== currentProject.path) return
    const ok = await confirm(
      t('character.deleteConfirm').replace('{name}', selectedCard.name || t('character.unnamed')),
      { title: t('character.deleteTitle'), confirmText: t('action.delete'), danger: true }
    )
    if (!ok || !isCharacterSourceCurrent(source) || !useCharacterStore.getState().characters.includes(selectedCard)) return
    await deleteCharacter(selectedCard.name, currentProject.path)
  }

  // 「从定稿生成档案」（单角色）：确认后仅针对当前选中角色执行
  // 线③ 第 3 条：状态机抽 useWorkflowCompletion（竞态防护 + 60s 超时显式失败）
  const { running: archiving, start: startArchive } = useWorkflowCompletion()
  const handleArchive = async () => {
    if (!selectedCard || !currentProject) return
    const source = captureCharacterSource()
    if (!source || source.path !== currentProject.path) return
    const ok = await confirm(t('character.archiveConfirm'), { title: t('character.archiveBtn'), confirmText: t('action.confirm') })
    if (!ok || !isCharacterSourceCurrent(source) || !useCharacterStore.getState().characters.includes(selectedCard)) return
    startArchive(
      () => runCharacterArchive(currentProject.path, selectedCard.name),
      {
        workflowType: 'post_process',
        onDone: (status) => {
          if (status === 'timeout') toast.error(t('character.archiveTimeout'))
          else if (status === 'failed') toast.error(t('character.archiveFailed'))
        },
      },
    )
  }

  // ===== 角色卡模板（~/.novelforge/templates/）：存为模板 / 应用模板 =====

  const [templates, setTemplates] = useState<Awaited<ReturnType<typeof listCharacterTemplates>>>([])
  const [templateStatus, setTemplateStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const templateListRequest = useRef(0)
  const templateApplyRequest = useRef(0)

  const loadTemplates = async () => {
    const request = ++templateListRequest.current
    setTemplateStatus('loading')
    try {
      const list = await listCharacterTemplates()
      if (request !== templateListRequest.current) return
      setTemplates(list)
      setTemplateStatus('ready')
    } catch (error) {
      if (request !== templateListRequest.current) return
      setTemplateStatus('error')
      renderLog('error', 'Load:Template', String(error))
    }
  }

  /** 存为模板：当前角色卡 → ~/.novelforge/templates/{角色名}.json（schema 校验在模板定义层） */
  const handleSaveTemplate = async () => {
    if (!selectedCard) return
    try {
      await saveCharacterTemplate(selectedCard)
      const message = t('template.saveSuccess').replace('{name}', () => selectedCard.name)
      toast.success(message)
      renderLog('info', 'Save:Template', message)
    } catch (e) {
      const message = t('template.saveFailed').replace('{error}', () => String(e))
      renderLog('error', 'Save:Template', message)
      toast.error(message)
    }
  }

  const handleApplyTemplate = async (template: (typeof templates)[number]) => {
    if (!selectedCard || mergingSelected) return
    const selectionCurrent = guardSelection()
    const request = ++templateApplyRequest.current
    const isCurrent = () => selectionCurrent() && request === templateApplyRequest.current
    try {
      const ok = await confirm(
        t('template.applyConfirm').replace('{name}', () => template.name),
        { title: t('template.applyTitle'), confirmText: t('template.applyBtn'), danger: true },
      )
      if (!ok || !isCurrent()) return
      const fields = await readCharacterTemplate(template.file)
      if (!isCurrent() || !useCharacterStore.getState().applyTemplate(selectedCard, fields)) return
      toast.success(t('template.applySuccess').replace('{name}', () => template.name))
    } catch (e) {
      if (!isCurrent()) return
      const message = t('template.applyFailed').replace('{error}', () => String(e))
      renderLog('error', 'Apply:Template', message)
      toast.error(message)
    }
  }

  /** 角色试演：新建绑定角色的 Agent 会话（角色 prompt 在 sendMessage 时注入）并打开 AI 面板 */
  const handleRoleplay = () => {
    if (!selectedCard) return
    void (async () => {
      const { useAgentStore } = await import('../../stores/agent-store')
      const { useLayoutStore } = await import('../../stores/layout-store')
      const conv = useAgentStore.getState().createConversation({
        roleplayCharacter: selectedCard.name,
        title: t('roleplay.newConversation').replace('{name}', selectedCard.name),
      })
      useLayoutStore.getState().setAIPanelOpen(true)
      // 视觉反馈：会话已创建并打开 AI 面板（此前点击后无感知）
      toast.success(t('roleplay.created').replace('{name}', selectedCard.name).replace('{title}', conv.title))
    })()
  }

  const handleSave = async () => {
    if (!currentProject || !selectedCard) return
    // 出场章节 JSON 校验（裸文本框可输入 5 / "1,5" —— 非法值曾导致角色列表/反向链接渲染崩溃）
    try {
      const parsed = JSON.parse(selectedCard.appearChapters || '[]')
      if (!Array.isArray(parsed) || parsed.some(n => typeof n !== 'number' || !Number.isFinite(n))) {
        toast.error(t('character.invalidAppearChapters'))
        return
      }
    } catch {
      toast.error(t('character.invalidAppearChapters'))
      return
    }
    const t0 = Date.now()
    try {
      await saveAll(currentProject.path)
      // 保存行为日志流：成功 info + toast 视觉反馈
      renderLog('info', 'Save:Character', t('log.render.characterSaveSuccess')
        .replace('{count}', String(characters.length))
        .replace('{ms}', String(Date.now() - t0)))
      toast.success(t('save.success'))
    } catch (e) {
      if (e instanceof CharacterEditCancelled) return
      // 失败：toast + error 日志（含原因）
      renderLog('error', 'Save:Character', t('log.render.characterSaveFailed').replace('{error}', () => String(e)))
      toast.error(t('save.failed').replace('{error}', String(e)))
    }
  }

  // ===== 渲染 =====

  return (
    <div className="h-full flex flex-col overflow-hidden bg-[var(--color-bg)]"
      onKeyDown={event => handleSaveShortcut(event, handleSave, !!selectedCard && !saving && (viewMode === 'edit' || viewMode === 'state'))}>
      {/* ═══ 工具栏：动作只剩「保存」（主操作）+「更多」（低频操作收进去）═══
          重构前这一条 36px 里塞了 **9 个控件**（4 个视图/动作按钮 + 生成档案 + 试演 +
          2 个模板图标 + 删除 + 保存）—— 光按钮就要 ~340px，而编辑区下限只有 320px
          （`EDITOR_MIN_PX`），窄编辑区必然挤出界。视图切换已独立成下方的页签。 */}
      <div
        className="flex items-center justify-between gap-2 px-3 h-9 flex-shrink-0"
        style={{
          borderBottom: '1px solid var(--color-border)',
          backgroundColor: 'var(--color-editor-bg)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {/* 标题只说「在编谁」。视图名不再拼进标题（拼法带来 `名字 — 编辑档案` 这类
              需要一个字符串拼出模式名的写法，而模式现在是下方当前页签） */}
          <span className="text-xs font-medium truncate" style={{ color: 'var(--color-text)' }}>
            {selectedCard
              ? (selectedCard.name || t('character.newCharacter'))
              : t('character.viewProfile')}
          </span>
          {selectedCard && dirty && (
            <span
              className="text-2xs flex-shrink-0 px-1 rounded"
              style={{ backgroundColor: 'rgba(var(--color-warning-rgb), 0.15)', color: 'var(--color-warning)' }}
            >
              {t('character.unsaved')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-shrink-0">
          {/* 保存 = 唯一主操作：图标按钮（与正文编辑器头部同款 icon-btn，10-18 评审统一入口形态）；
              dirty 时点亮 accent；只在两个可编辑视图出现 —— 图谱/反向链接是只读视图，摆个保存键是噪音 */}
          {selectedCard && (viewMode === 'edit' || viewMode === 'state') && (
            <button
              className="icon-btn"
              style={{ width: 28, height: 28, color: dirty ? 'var(--color-accent)' : 'var(--color-text-secondary)' }}
              onClick={handleSave}
              disabled={saving}
              title={saving ? t('status.saving') : saveTitle}
            >
              <Save size={13} strokeWidth={1.5} />
            </button>
          )}

          {selectedCard ? (
            <div className="relative" ref={menuAnchorRef}>
              <Button
                variant="outline"
                size="sm"
                className="px-1.5"
                onClick={() => { setMenuOpen(v => !v); if (!menuOpen) void loadTemplates() }}
                title={t('charList.more')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                style={{ anchorName: '--char-more' } as React.CSSProperties}
              >
                <MoreHorizontal size={14} />
              </Button>
              {menuOpen && (
                <PopoverSurface anchorName="--char-more" placement="below-end" className="py-1" style={{ minWidth: 216 }}>
                  {/* 从定稿生成档案：仅当前选中角色，确认后由工作流驱动（执行中禁用防重入） */}
                  <MenuItem
                    icon={<Sparkles size={12} />}
                    label={archiving ? t('character.archiveRunning') : t('character.archiveBtn')}
                    disabled={archiving}
                    onClick={() => { setMenuOpen(false); void handleArchive() }}
                  />
                  {/* 角色试演：新建绑定角色的 Agent 会话并打开 AI 面板（OOC 约束在 roleplay prompt 内） */}
                  <MenuItem
                    icon={<MessagesSquare size={12} />}
                    label={t('roleplay.enter')}
                    onClick={() => { setMenuOpen(false); handleRoleplay() }}
                  />
                  {currentProject?.writeToken && selectedCard?.uid && (
                    <MenuItem icon={<Drama size={12} />} label={t('tavern.bring')}
                      onClick={() => { setMenuOpen(false); openTavernTab({ uid: selectedCard.uid }) }} />
                  )}
                  <div className="my-1" style={{ height: 1, backgroundColor: 'var(--color-border)' }} />
                  {/* 角色卡模板：存为模板（当前卡 → ~/.novelforge/templates/） */}
                  <MenuItem
                    icon={<BookmarkPlus size={12} />}
                    label={t('template.saveAs')}
                    onClick={() => { setMenuOpen(false); void handleSaveTemplate() }}
                  />
                  {/* 应用模板：模板是「选一个值」而非命令，但数量少、又要在同一步完成，
                      故就地平铺成菜单里的一个分组（不引子菜单） */}
                  <div className="px-3 pt-1 text-2xs" style={{ color: 'var(--color-text-muted)' }}>
                    {t('template.apply')}
                  </div>
                  {templateStatus !== 'ready' || templates.length === 0 ? (
                    <div className="px-3 pb-1 text-2xs" style={{ color: 'var(--color-text-muted)' }}>
                      {t(templateStatus === 'loading' ? 'status.loading' : templateStatus === 'error' ? 'template.loadFailed' : 'template.empty')}
                    </div>
                  ) : (
                    templates.map(tp => (
                      <MenuItem
                        key={tp.file}
                        icon={<FileInput size={12} />}
                        label={tp.name}
                        disabled={mergingSelected}
                        onClick={() => { setMenuOpen(false); void handleApplyTemplate(tp) }}
                      />
                    ))
                  )}
                  <div className="my-1" style={{ height: 1, backgroundColor: 'var(--color-border)' }} />
                  {/* 删除 = 不可逆且低频：收进菜单末尾，用 danger 着色与确认框双保险 */}
                  <MenuItem
                    icon={<Trash2 size={12} />}
                    label={t('action.delete')}
                    danger
                    onClick={() => { setMenuOpen(false); void handleDelete() }}
                  />
                </PopoverSurface>
              )}
            </div>
          ) : viewMode !== 'graph' && !sidebarOwnsRoster ? (
            /* 无选中角色时没有「卡」可编辑，只剩图谱值得看（点节点即回到档案） */
            <Button variant="outline" size="sm" onClick={() => { setListFor(undefined); setViewMode('graph') }} title={t('character.viewRelations')}>
              <Network size={12} /> {t('character.viewGraph')}
            </Button>
          ) : null}
        </div>
      </div>

      {/* ═══ 视图条：四个视图各自成段，当前视图常驻可见 ═══
          重构前这里是「按钮标签在两态之间互换」（当前状态 ⇄ 基础设定）+ 两个独立按钮，
          从界面上看不出其实有四个视图。只在有选中角色时出现：四段里三段都需要一张卡。 */}
      {selectedCard && (
        <div
          className="flex items-center px-3 py-1 flex-shrink-0"
          style={{ borderBottom: '1px solid var(--color-border)', backgroundColor: 'var(--color-editor-bg)' }}
        >
          <ViewTabs<CharacterView>
            size="sm"
            value={viewMode}
            onChange={setViewMode}
            items={[
              { value: 'edit', label: t('character.viewEdit'), title: t('character.backToEdit') },
              { value: 'state', label: t('character.viewState'), title: t('character.viewCurrentState') },
              { value: 'graph', label: t('character.viewGraph'), title: t('character.viewRelations') },
              { value: 'backlinks', label: t('character.backlinks'), title: t('character.viewBacklinks') },
            ]}
          />
        </div>
      )}

      <FeatureSplit detailOpen={viewMode === 'graph' || (Boolean(selectedCard) && listFor !== selectedName)}
        onBack={() => {
          setListFor(selectedName)
          if (viewMode === 'graph') setViewMode('edit')
        }} list={sidebarOwnsRoster ? null : (
          characters.length === 0
            ? <BaseEmptyState icon={<Users size={24} />} message={t('character.selectOrCreate')} />
            : characters.map(character => (
              <MenuRow key={character.name} title={character.name || t('character.newCharacter')} titleHint={character.name}
                current={selectedName === character.name ? 'page' : undefined} active={selectedName === character.name}
                onPrimary={() => {
                  useCharacterStore.getState().setSelectedName(character.name)
                  setViewMode('edit')
                  setListFor(undefined)
                }} />
            ))
        )}>
      {/* 主体区 */}
      <fieldset disabled={mergingSelected && (viewMode === 'edit' || viewMode === 'state')} className="flex-1 min-w-0 overflow-y-auto relative">
        {viewMode === 'graph' ? (
          <RelationshipGraph
            characters={characters}
            selectedName={selectedName}
            onSelect={(name) => {
              setListFor(undefined)
              setViewMode('edit')
              useCharacterStore.getState().setSelectedName(name)
            }}
          />
        ) : viewMode === 'backlinks' && selectedCard ? (
          <CharacterBacklinks character={selectedCard} allCharacters={characters}
            onSelect={name => useCharacterStore.getState().setSelectedName(name)} />
        ) : !selectedCard ? (
          <BaseEmptyState
            icon={<Users size={36} />}
            message={currentProject ? t('character.selectOrCreate') : t('empty.pleaseOpenProject')}
            opacity={currentProject ? 0.3 : 0.4}
          />
        ) : viewMode === 'state' ? (
          <div className="max-w-2xl mx-auto px-6 py-4">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-bold text-[var(--color-text)]">
                {t('character.stateProfile')}
              </h3>
              <span className="text-xs text-[var(--color-text-secondary)]">
                {t('character.lastUpdated').replace('{n}', String(selectedCard.currentState?.updatedAtChapter ?? 0))}
              </span>
            </div>
            <div className="space-y-3">
              {([
                ['location', 'character.state.location'],
                ['powerLevel', 'character.state.powerLevel'],
                ['physicalState', 'character.state.physicalState'],
                ['mentalState', 'character.state.mentalState'],
                ['keyItems', 'character.state.keyItems'],
                ['recentEvents', 'character.state.recentEvents'],
              ] as const).map(([field, labelKey]) => (
                <div key={field}>
                  <Label>{t(labelKey)}</Label>
                  <MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit
                    value={selectedCard.currentState?.[field]?.toString() ?? ''}
                    onChange={(e) => {
                      const cs: CharacterCurrentState = {
                        ...(selectedCard.currentState ?? EMPTY_STATE),
                        [field]: e.target.value,
                      }
                      updateField(selectedCard.name, 'currentState', cs)
                    }}
                    rows={2}
                    placeholder={`${t(labelKey)}...`}
                  />
                </div>
              ))}
            </div>
            {!selectedCard.currentState && (
              <div className="mt-4 p-3 rounded-lg bg-[var(--color-hover)] text-xs text-[var(--color-text-secondary)]">
                {t('character.stateHint')}
              </div>
            )}
            {currentProject && selectedCard.uid && (
              <StoryMemoryLedgerPanel
                scopeKey={JSON.stringify([currentProject.path, projectSession, selectedCard.uid])}
                characterUid={selectedCard.uid} />
            )}
          </div>
        ) : (
          <div className="max-w-2xl mx-auto px-6 py-4">
            <div className="space-y-3">
              <SectionHeader title={t('character.basicSettings')} />
              {/* 以编辑区实际宽度决定列数，侧栏展开时字段自动换行。 */}
              <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
                <div><Label>{t('character.name')}</Label><Input ref={nameInputRef} value={selectedCard.name} onChange={(e) => updateField(selectedCard.name, 'name', e.target.value)} /></div>
                <div>
                  <Label>{t('character.tier')}</Label>
                  <Select
                    value={String(selectedCard.tier ?? 2)}
                    onValueChange={(v) => updateField(selectedCard.name, 'tier', parseInt(v))}
                  >
                    <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {[1, 2, 3].map(k => (
                        <SelectItem key={k} value={String(k)}><SemanticLabel name={characterTier(k).icon}>{t(characterTier(k).label)}</SemanticLabel></SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>{t('character.position')}</Label>
                  <Select value={selectedCard.role} onValueChange={(v) => updateField(selectedCard.name, 'role', v as typeof selectedCard.role)}>
                    <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {(Object.keys(characterRoles) as Array<keyof typeof characterRoles>).map(k => (
                        <SelectItem key={k} value={k}><SemanticLabel name={k}>{t(characterRoles[k])}</SemanticLabel></SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {selectedCard.role === 'protagonist' && <div>
                <SectionHeader title={t('characterPlanning.protagonistRomance').replace('{name}', () => selectedCard.name)} />
                <CharacterIntentSummary intent={currentProject?.characterPlanning?.protagonistRomances
                  .find(intent => intent.characterUid === selectedCard.uid)} />
              </div>}

              {/* 出场章节 + 标签 — 所有 tier 通用 */}
              <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
                <div>
                  <Label>{t('character.appearChapters')}</Label>
                  <Input
                    value={selectedCard.appearChapters || '[]'}
                    onChange={(e) => updateField(selectedCard.name, 'appearChapters', e.target.value)}
                    placeholder="[1,5,10]"
                  />
                </div>
                <div>
                  <Label>{t('character.tags')}</Label>
                  <Input
                    value={tagsDisplay}
                    onChange={(e) => onTagsChange(e.target.value)}
                    placeholder={t('character.tagsPlaceholder')}
                  />
                </div>
              </div>

              {/* 别名（昵称/称号）— P0-1：匹配层的手动登记入口 */}
              <div>
                <Label>{t('character.aliases')}</Label>
                <Input
                  value={aliasesDisplay}
                  onChange={(e) => onAliasesChange(e.target.value)}
                  placeholder={t('character.aliasesHint')}
                />
              </div>

              {/* === 档案区：tier 1-2 才有（tier 3 是配角简档，只有基础设定 + 备注） === */}
              {(selectedCard.tier ?? 2) <= 2 && (
                <>
                  <SectionHeader title={t('character.viewProfile')} />
                  <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
                    <div><Label>{t('character.gender')}</Label><Input value={selectedCard.gender} onChange={(e) => updateField(selectedCard.name, 'gender', e.target.value)} /></div>
                    <div><Label>{t('character.age')}</Label><Input value={selectedCard.age} onChange={(e) => updateField(selectedCard.name, 'age', e.target.value)} /></div>
                  </div>
                  <div><Label>{t('character.appearance')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.appearance} onChange={(e) => updateField(selectedCard.name, 'appearance', e.target.value)} rows={3} /></div>
                  <div><Label>{t('character.personality')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.personality} onChange={(e) => updateField(selectedCard.name, 'personality', e.target.value)} rows={3} /></div>

                  {/* === Tier 1: 完整档案（嵌套在档案区内，少一层分区标题） === */}
                  {(selectedCard.tier ?? 2) <= 1 && (
                    <>
                      <div><Label>{t('character.background')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.background} onChange={(e) => updateField(selectedCard.name, 'background', e.target.value)} rows={4} /></div>
                      <div><Label>{t('character.abilities')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.abilities} onChange={(e) => updateField(selectedCard.name, 'abilities', e.target.value)} rows={3} /></div>
                      <div><Label>{t('character.motivation')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.motivation} onChange={(e) => updateField(selectedCard.name, 'motivation', e.target.value)} rows={2} /></div>
                      {/* 结构化关系编辑器 */}
                      <StructuredRelations
                        relations={selectedCard.relations || '[]'}
                        allCharacters={characters.map(c => c.name)}
                        currentName={selectedCard.name}
                        onChange={(val) => updateField(selectedCard.name, 'relations', val)}
                        t={t}
                      />
                      {/* 旧版关系文本（保留兼容）——2026-09-28 走查：折叠头与设置页「高级设置」统一
                          走 ui/Disclosure（箭头/hover 底色/扩点击区/次级色四要素由其保证）；
                          此前手写 details+summary 是 micro+muted，与说明文字同款、看不出可点 */}
                      <Disclosure label={t('character.legacyRelations')} className="mt-2">
                        <MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.relationships} onChange={(e) => updateField(selectedCard.name, 'relationships', e.target.value)} rows={3} placeholder={t('character.legacyPlaceholder')} />
                      </Disclosure>
                      <div><Label>{t('character.arc')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.arc} onChange={(e) => updateField(selectedCard.name, 'arc', e.target.value)} rows={3} /></div>
                    </>
                  )}
                </>
              )}

              {/* 所有 tier 通用：备注 */}
              <div><Label>{t('character.notes')}</Label><MarkdownField key={selectedCard.uid ?? selectedName} compact startInEdit value={selectedCard.notes} onChange={(e) => updateField(selectedCard.name, 'notes', e.target.value)} rows={2} /></div>

              {/* === 生命周期 + 角色合并（P1-6） === */}
              <LifecycleMergeSection
                key={selectedCard.name}
                char={selectedCard}
                characters={characters}
                t={t}
                guardSelection={guardSelection}
                onOpenBacklinks={() => setViewMode('backlinks')}
              />

              {/* tier 3 提示 */}
              {(selectedCard.tier ?? 2) >= 3 && (
                <div className="p-2 rounded text-micro" style={{ backgroundColor: 'var(--color-hover)', color: 'var(--color-text-muted)' }}>
                  {t('character.tier3Hint')}
                </div>
              )}
            </div>
          </div>
        )}
      </fieldset>
      </FeatureSplit>
    </div>
  )
}

// ===== 分区标题 =====

/**
 * 表单分区标题 —— 「小标题 + 一条细线」。
 *
 * 为什么需要它：tier 1 角色的档案有 16 个字段，从顶排到底全靠 Label 区分，
 * 滚动时没有任何落点（此前唯一的分区手法是生命周期区前的一条 `border-t`）。
 * 分区只加给「多字段成组」的段落，单个字段（备注）不配分区标题。
 */
function SectionHeader({ title, id }: { title: string; id?: string }) {
  return (
    <div className="flex items-center gap-2 pt-2">
      <h3 id={id} className="text-xs font-semibold" style={{ color: 'var(--color-text)' }}>{title}</h3>
      <div className="flex-1" style={{ height: 1, backgroundColor: 'var(--color-border)' }} />
    </div>
  )
}

// ===== 生命周期 + 角色合并（P1-6） =====

const DUP_REASON_KEYS: Record<DuplicateReason, TextKey> = {
  'alias-equals-name': 'character.dupReasonAlias',
  'shared-alias': 'character.dupReasonShared',
  'name-similar': 'character.dupReasonSimilar',
}

/** 生命周期状态展示文案 */
const STATUS_KEYS: Record<string, TextKey> = {
  active: 'character.statusActive',
  departed: 'character.statusDeparted',
  dead: 'character.statusDead',
}

function LifecycleMergeSection({ char, characters, t, guardSelection, onOpenBacklinks }: {
  char: CharacterCard
  characters: Array<{ name: string; aliases?: unknown }>
  t: ReturnType<typeof useTranslation>['t']
  guardSelection: () => () => boolean
  onOpenBacklinks: () => void
}) {
  const statusId = useId()
  const drafts = useCharacterChapterDrafts()
  const chapters = useMemo(() => readAppearanceChapters(char.appearChapters), [char.appearChapters])
  const appearCount = chapters.length || char.appearCount || 0
  const firstChapter = chapters[0] ?? char.firstChapter ?? 0
  const lastChapter = chapters.at(-1) ?? char.lastChapter ?? 0
  const status = char.status && Object.hasOwn(STATUS_KEYS, char.status) ? char.status : 'active'
  const mergeCandidates = characters.filter(candidate => candidate.name && candidate.name !== char.name)
  const [merging, setMerging] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const mergePending = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // 疑似重复对（与当前角色相关；置信度降序）
  const duplicates = useMemo(
    () => findPairsForCharacter(characters, char.name),
    [characters, char.name],
  )

  const doMerge = async (target: string, source: string) => {
    if (mergePending.current) return
    const isCurrent = guardSelection()
    mergePending.current = true
    setMerging(true)
    try {
      const preview = await useCharacterStore.getState().previewMerge(target, source)
      if (!mounted.current || !isCurrent()) return
      const names = (message: string) => message.replace(/\{source\}|\{target\}/g, key =>
        key === '{source}' ? preview.input.source.name : preview.input.target.name)
      const ok = await confirm(names(t('character.mergeConfirm')), {
        title: t('character.mergeTitle'), confirmText: t('action.confirm'), danger: true,
      })
      if (!ok || !mounted.current || !isCurrent()) return
      await useCharacterStore.getState().commitMerge(preview)
      if (!isCharacterSourceCurrent(preview.origin)) return
      const message = names(t('character.mergeSuccess'))
      renderLog('info', 'Save:Character', message)
      toast.success(message)
      try {
        await refreshCharacterMergeProjections(preview.origin, preview.input)
      } catch (error) {
        if (!isCharacterSourceCurrent(preview.origin)) return
        const message = t('editor.refreshFailed').replace('{error}', () => String(error))
        renderLog('warn', 'Refresh:Character', message)
        toast.error(message)
      }
    } catch (e) {
      if (e instanceof CharacterEditCancelled || !mounted.current || !isCurrent()) return
      const message = t('character.mergeFailed').replace('{error}', () => String(e))
      renderLog('error', 'Save:Character', message)
      toast.error(message)
    } finally {
      mergePending.current = false
      if (mounted.current) {
        setMerging(false)
        setMergeTarget('')
      }
    }
  }

  const otherName = (pair: DuplicatePair): string => pair.a === char.name ? pair.b : pair.a

  return (
    <section className="space-y-3" aria-labelledby={`${statusId}-section`}>
      <SectionHeader id={`${statusId}-section`} title={t('character.lifecycleSection')} />
      <div className="nf-character-lifecycle">
        <div className="nf-character-card">
          <Label htmlFor={statusId} className="nf-character-card-title">
            <Activity size={14} aria-hidden="true" /> {t('character.status')}
          </Label>
          <Select
            value={status}
            onValueChange={(v) => useCharacterStore.getState().updateField(char.name, 'status', v)}
          >
            <SelectTrigger id={statusId} aria-describedby={`${statusId}-hint`} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {Object.entries(STATUS_KEYS).map(([k, key]) => (
                <SelectItem key={k} value={k}>
                  <span className="nf-character-status"><span data-status={k} aria-hidden="true" />{t(key)}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id={`${statusId}-hint`} className="nf-character-note">{t('character.statusHint')}</p>
        </div>
        <div className="nf-character-card">
          <h4 className="nf-character-card-title"><BookOpen size={14} aria-hidden="true" /> {t('character.appearStats')}</h4>
          {appearCount > 0 || firstChapter > 0 || lastChapter > 0 ? (
            <>
              <dl className="nf-character-appearance-stats">
                <div><dt>{t('character.appearCount')}</dt><dd>{appearCount > 0 ? appearCount : '—'}</dd></div>
                <div><dt>{t('character.firstChapter')}</dt><dd>{firstChapter > 0 ? <CharacterChapterLink chapter={firstChapter} drafts={drafts} /> : '—'}</dd></div>
                <div><dt>{t('character.lastChapter')}</dt><dd>{lastChapter > 0 ? <CharacterChapterLink chapter={lastChapter} drafts={drafts} /> : '—'}</dd></div>
              </dl>
              {chapters.length > 0 && (
                <Button variant="ghost" size="sm" className="mt-1 self-start" onClick={onOpenBacklinks} type="button">
                  {t('character.viewAppearanceChapters')} <ArrowRight size={12} aria-hidden="true" />
                </Button>
              )}
            </>
          ) : <p className="nf-character-note">{t('character.backlinks.noChapters')}</p>}
        </div>
      </div>

      <div className="nf-character-card">
        <h4 className="nf-character-card-title">
          <GitMerge size={14} aria-hidden="true" /> {t('character.mergeTitle')}
        </h4>
        {duplicates.length === 0 ? (
          <p className="nf-character-note">{t('character.noDuplicates')}</p>
        ) : (
          <>
            <p className="nf-character-note">{t('character.duplicateTitle')}</p>
            <ul className="nf-character-merge-list">
              {duplicates.map(pair => {
                const other = otherName(pair)
                return (
                  <li key={other}>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium" title={other}>{other}</div>
                      <div className="nf-character-note">{t(DUP_REASON_KEYS[pair.reason])}</div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Button type="button" variant="outline" size="sm" disabled={merging} onClick={() => void doMerge(char.name, other)}>
                        {t('character.mergeIntoCurrent')}
                      </Button>
                      <Button type="button" variant="outline" size="sm" className="min-w-0 max-w-full" disabled={merging}
                        onClick={() => void doMerge(other, char.name)} title={t('character.mergeIntoOther').replace('{name}', other)}>
                        <span className="truncate">{t('character.mergeIntoOther').replace('{name}', other)}</span>
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </>
        )}

        {mergeCandidates.length > 0 && (
          <div className="nf-character-merge-actions">
            <Select value={mergeTarget} onValueChange={setMergeTarget} disabled={merging}>
              <SelectTrigger className="min-w-0 max-w-full flex-1" aria-label={t('character.mergeToPlaceholder')}>
                <SelectValue placeholder={t('character.mergeToPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {mergeCandidates.map(c => <SelectItem key={c.name} value={c.name}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button type="button" variant="outline" size="lg" disabled={merging || !mergeTarget} onClick={() => void doMerge(mergeTarget, char.name)}>
              <GitMerge size={14} aria-hidden="true" /> {t('character.mergeBtn')}
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}

// ===== 结构化关系编辑器 =====

function getRelTypeMap(t: ReturnType<typeof useTranslation>['t']): Record<string, string> {
  return Object.fromEntries(Object.entries(relationLabels).map(([type, key]) => [type, t(key)]))
}


function StructuredRelations({
  relations, allCharacters, currentName, onChange, t,
}: {
  relations: string
  allCharacters: string[]
  currentName: string
  onChange: (val: string) => void
  t: ReturnType<typeof useTranslation>['t']
}) {
  const [adding, setAdding] = useState(false)
  const [newTarget, setNewTarget] = useState('')
  const [newType, setNewType] = useState('ally')
  const [newLabel, setNewLabel] = useState('')
  // P2-3：关系起始章节（0 = 未知；图谱/反链展示 sinceChapter）
  const [newSinceChapter, setNewSinceChapter] = useState('0')

  const relTypes = getRelTypeMap(t)

  let rels: Array<{ target: string; type: string; label: string; sinceChapter: number }> = []
  try { rels = JSON.parse(relations || '[]') } catch { rels = [] }

  const available = allCharacters.filter(n => n && n !== currentName && !rels.some(r => r.target === n))

  const removeRelation = (target: string) => {
    onChange(JSON.stringify(rels.filter(r => r.target !== target)))
  }

  const addRelation = () => {
    if (!newTarget) return
    const since = parseInt(newSinceChapter, 10)
    onChange(JSON.stringify([...rels, {
      target: newTarget,
      type: newType,
      label: newLabel || newType,
      sinceChapter: Number.isFinite(since) && since > 0 ? since : 0,
    }]))
    setNewTarget(''); setNewLabel(''); setNewSinceChapter('0'); setAdding(false)
  }

  return (
    <div>
      <Label>
        <span className="flex items-center gap-1">
          <Link2 size={11} />
          {t('character.relations')}
        </span>
      </Label>

      {rels.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {rels.map(r => (
            <span
              key={r.target}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border cursor-default group"
              style={{
                backgroundColor: 'var(--color-bg-elevated)',
                borderColor: 'var(--color-border)',
              }}
            >
              <span className="font-medium text-[var(--color-text)]">{r.target}</span>
              <span className="text-micro opacity-60">{relTypes[r.type] || r.type}</span>
              {r.label && r.label !== r.type && <span className="text-micro opacity-40">· {r.label}</span>}
              <button
                className="ml-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 hover:text-[var(--color-error)] transition-all"
                onClick={() => removeRelation(r.target)}
                type="button"
              >
                <X size={10} />
              </button>
            </span>
          ))}
        </div>
      )}

      {adding ? (
        <div className="flex items-center gap-1.5 mt-1">
          <Select value={newTarget} onValueChange={setNewTarget}>
            <SelectTrigger className="w-full"><SelectValue placeholder={`${t('action.select')}...`} /></SelectTrigger>
            <SelectContent>
              {available.map(n => <SelectItem key={n} value={n}>{n}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={newType} onValueChange={setNewType}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {Object.entries(relTypes).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
            </SelectContent>
          </Select>
          <Input
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder={t('character.relLabel')}
            className="w-24 text-xs"
          />
          {/* P2-3：关系起始章节（0 = 未知） */}
          <Input
            type="number"
            min={0}
            value={newSinceChapter}
            onChange={(e) => setNewSinceChapter(e.target.value)}
            placeholder={t('character.relSince')}
            className="w-16 text-xs"
          />
          <button onClick={addRelation} className="p-1 rounded bg-[var(--color-accent)] text-white cursor-pointer" type="button">
            <CreateIcon size={12} />
          </button>
          <button onClick={() => setAdding(false)} className="p-1 text-[var(--color-text-muted)] cursor-pointer bg-transparent border-0" type="button">
            <X size={10} />
          </button>
        </div>
      ) : (
        /* 2026-09-28 走查：此前是 text-micro+muted 的手写文字按钮，与说明文字同款、看不出可点；
           改用同页范式（「合并」「角色图谱」同款 Button outline/sm），无可选角色时 disabled + title */
        <Button
          variant="outline"
          size="sm"
          className="mt-1"
          disabled={available.length === 0}
          title={available.length === 0 ? t('character.noTarget') : undefined}
          onClick={() => setAdding(true)}
        >
          <CreateIcon size={14} /> {t('character.addRelation')}
        </Button>
      )}
    </div>
  )
}
