import { useRef, useState, useCallback } from 'react'
import {
  Plus,
  ChevronDown,
  ArrowRight,
  Square,
  FileText,
  AtSign,
  Workflow,
  Sparkles,
  Zap,
  ImagePlus,
  X,
} from 'lucide-react'
import { resolveChatModelId, useAgentStore } from '../../../stores/agent-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useThinkingStore } from '../../../stores/thinking-store'
import { thinkingLevelSpec } from '../../../shared/thinking-level'
import { useOutsideClick } from '../../../hooks/useOutsideClick'
import { useEscapeKey } from '../../../hooks/useEscapeKey'
import { useFloatingPosition } from '../../../hooks/useFloatingPosition'
import { useTranslation } from '../../../hooks/useTranslation'
import { Badge } from '../../ui/Badge'
import { MenuItem } from '../../ui/MenuItem'
import MarkdownFormatMenu from '../../ui/MarkdownFormatMenu'
import { formatTextarea } from '../../ui/markdown-format'
import MarkdownContent from '../../ui/MarkdownContent'
import { Button } from '../../ui/Button'
import SlashCommandMenu from './SlashCommandMenu'
import MentionMenu from './MentionMenu'
import FilePickerMenu from './FilePickerMenu'
import { PopoverSurface } from '../../ui/PopoverSurface'
import ThinkingLevelSlider, { ThinkingLevelIcon } from '../../ui/ThinkingLevelSlider'
import { useAgentComposerDraft, useAgentPanelScope } from './agent-panel-session'
import { isCompactCommand } from '../../../services/agent/compact-command'
import { isLlmImage } from '../../../shared/llm-native-input'
import type { LLMImageInput } from '../../../shared/ipc-channels'
import '../runtime-panels.css'
import './agent-popovers.css'
import {
  getAllSlashCommands,
  isContextCommand,
  type SlashCommand,
  type MentionTarget,
} from '../../../services/agent/intent-router'

/**
 * 写作搭档输入区。输入草稿按当前项目会话和对话隔离。
 */
export default function AgentInputBox() {
  const scope = useAgentPanelScope()
  const id = useAgentStore(s => s.activeConversationId)
  return <AgentComposer key={JSON.stringify([scope, id])} />
}

function AgentComposer() {
  const [inputText, setInputText] = useAgentComposerDraft()
  const [previewFormat, setPreviewFormat] = useState(false)
  const [pickedImage, setPickedImage] = useState<{ name: string; image: LLMImageInput } | null>(null)
  const [readingImage, setReadingImage] = useState(false)
  const [imageReadFailed, setImageReadFailed] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const imageField = useRef<HTMLInputElement>(null)
  const { t } = useTranslation()
  // 原子 selector：action/原始值引用稳定，流式期间不随整 store 每 50ms 重渲染
  const generating = useAgentStore(s => s.generating)
  const savingCompaction = useAgentStore(s => s.manualCompaction?.stage === 'saving'
    && s.manualCompaction.conversationId === s.activeConversationId)
  const sendMessage = useAgentStore(s => s.sendMessage)
  const cancelGeneration = useAgentStore(s => s.cancelGeneration)
  const setModelId = useAgentStore(s => s.setModelId)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const modelRoutes = useLLMStore(s => s.modelRoutes)
  // 思考等级是全局配置（所有对话与 AI 调用共用），不随会话切换
  const level = useThinkingStore(s => s.level)
  const setLevel = useThinkingStore(s => s.setLevel)

  // 过滤出非仅限 embedding 专用的模型
  const chatModels = models.filter(m => !(m.purposes.length === 1 && m.purposes[0] === 'embedding'))

  // 活跃会话的 modelId（原始值 selector，流式期间值稳定，不触发重渲染）
  const activeModelId = useAgentStore(s => s.conversations.find(c => c.id === s.activeConversationId)?.modelId)
  const currentModelId = activeModelId ?? defaultModelId

  // 找到当前模型信息
  const currentModel = models.find(m => m.id === currentModelId)
  const attachmentModelId = modelRoutes.strategy === 'dynamic'
    ? resolveChatModelId({ modelId: activeModelId ?? null }) : currentModelId
  const acceptsImage = models.find(model => model.id === attachmentModelId)?.inputTypes?.includes('image') === true

  const readImage = (file?: File) => {
    if (!file) return
    setImageReadFailed(false)
    if (file.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setImageReadFailed(true)
      return
    }
    // 仅在当前会话的输入框中读取用户选中的文件，发送前仍可移除。
    const reader = new FileReader()
    setReadingImage(true)
    reader.onload = () => {
      const base64 = typeof reader.result === 'string' ? reader.result.split(',', 2)[1] : ''
      const image = { mimeType: file.type as LLMImageInput['mimeType'], base64 }
      if (isLlmImage(image)) setPickedImage({ name: file.name, image })
      else setImageReadFailed(true)
    }
    reader.onerror = () => setImageReadFailed(true)
    reader.onloadend = () => setReadingImage(false)
    reader.readAsDataURL(file)
  }

  // 当前档位规格（触发器徽章与滑块同源）
  const levelSpec = thinkingLevelSpec(level)

  // 下拉菜单状态
  const [showContextMenu, setShowContextMenu] = useState(false)
  // 模型 + 思考等级合并弹窗（单一入口）
  const [showModelThinkingMenu, setShowModelThinkingMenu] = useState(false)
  // 可视化添加文件选择器（+ 菜单 → 添加文件）
  const [showFilePicker, setShowFilePicker] = useState(false)
  // + 菜单 → 工作流命令展开态（分组列出内置命令 / Skill）
  const [showCommands, setShowCommands] = useState(false)

  // / 命令和 @ 提及菜单状态
  const [showSlashMenu, setShowSlashMenu] = useState(false)
  const [slashQuery, setSlashQuery] = useState('')
  const [showMentionMenu, setShowMentionMenu] = useState(false)
  const [mentionQuery, setMentionQuery] = useState('')

  // 检测输入是否触发 / 或 @ 菜单
  const handleInputChange = useCallback((value: string) => {
    setInputText(value)

    // 检测 / 命令
    if (value.startsWith('/')) {
      const q = value.slice(1).split(' ')[0] ?? ''
      setSlashQuery(q)
      setShowSlashMenu(true)
      setShowMentionMenu(false)
    } else {
      setShowSlashMenu(false)
    }

    // 检测 @ 提及（在光标位置前面找 @）
    const lastAt = value.lastIndexOf('@')
    if (lastAt >= 0) {
      const afterAt = value.slice(lastAt + 1)
      // @ 后跟空格或中文标点（如"@世界观.md，帮我看看"）视为提及已结束——
      // 只按空格判断会误触发空结果菜单并吞掉回车导致无法发送
      if (!/[\s，。！？；：、（）]/.test(afterAt)) {
        setMentionQuery(afterAt)
        setShowMentionMenu(true)
        setShowSlashMenu(false)
      } else {
        setShowMentionMenu(false)
      }
    } else {
      setShowMentionMenu(false)
    }
  }, [setInputText])

  // 选择 / 命令
  const handleSlashSelect = useCallback((cmd: SlashCommand) => {
    setShowSlashMenu(false)
    setPreviewFormat(false)
    if (cmd.source === 'skill' || cmd.takesArgs) {
      // 带参数的命令先写入输入框，作者可以补充目标。
      setInputText(`/${cmd.name} `)
    } else {
      // 内置命令：直接发送
      setInputText('')
      sendMessage(`/${cmd.name}`)
    }
    textareaRef.current?.focus()
  }, [sendMessage, setInputText])

  // 选择 @ 提及
  const handleMentionSelect = useCallback((target: MentionTarget) => {
    setShowMentionMenu(false)
    // 替换最后一个 @ 及其后面的文字为 @提及文本
    // （固定目标用 displayName；文件目标用相对路径，发送时可解析回文件）
    const lastAt = inputText.lastIndexOf('@')
    if (lastAt >= 0) {
      const before = inputText.slice(0, lastAt)
      setInputText(`${before}@${target.insertText ?? target.displayName} `)
    }
    textareaRef.current?.focus()
  }, [inputText, setInputText])

  const contextRef = useRef<HTMLDivElement>(null)
  const modelThinkingRef = useRef<HTMLDivElement>(null)
  // 用工具栏剩余宽度作为锚点。切档时按钮文字宽度变化，锚点边缘仍保持原位。
  const modelThinkingPopover = useFloatingPosition<HTMLDivElement>(modelThinkingRef, showModelThinkingMenu, {
    placement: 'above',
    align: 'end',
  })
  const filePickerRef = useRef<HTMLDivElement>(null)
  /** 输入区容器 = 三个辅助菜单（@提及 / 斜杠命令 / 文件选择）的定位锚点 */
  const inputAreaRef = useRef<HTMLDivElement>(null)

  // 上下文菜单浮在整个窗口之上（锚点：+ 按钮容器；须在 contextRef 之后声明）
  const contextMenuRef = useFloatingPosition<HTMLDivElement>(contextRef, showContextMenu, { placement: 'above', align: 'start' })

  // 点击外部关闭下拉（用 useOutsideClick 统一管理三个 ref）
  // 关闭 + 菜单时同时收起工作流命令展开态——下次打开从折叠状态开始
  useOutsideClick(contextRef, () => {
    setShowContextMenu(false)
    setShowCommands(false)
  }, showContextMenu)
  useOutsideClick(modelThinkingRef, () => setShowModelThinkingMenu(false), showModelThinkingMenu)
  useOutsideClick(filePickerRef, () => setShowFilePicker(false), showFilePicker)
  // Esc 与点击外部成对：四个自绘浮层此前只有后者（同应用内 Radix 系/右键菜单/气泡菜单都有 Esc）
  useEscapeKey(() => {
    setShowContextMenu(false)
    setShowCommands(false)
  }, showContextMenu)
  useEscapeKey(() => setShowModelThinkingMenu(false), showModelThinkingMenu)
  useEscapeKey(() => setShowFilePicker(false), showFilePicker)

  /** 可视化选择文件后追加 "@路径 " 到输入框（与 @ 提及同解析/预取链路） */
  const handleFileSelect = useCallback((path: string) => {
    setShowFilePicker(false)
    setInputText(prev => `${prev.trimEnd()}${prev.trimEnd() ? ' ' : ''}@${path} `)
    textareaRef.current?.focus()
  }, [setInputText])

  // 生成中可以查看上下文明细或排队压缩，普通输入仍保留发送键的停止行为。
  const viewingContext = isContextCommand(inputText)
  const stopping = generating && !isCompactCommand(inputText) && !viewingContext
  const savingBlocksSend = savingCompaction && !viewingContext
  // 本地命令只消费输入文字，已选图片保留给下一条普通消息。
  const messageImage = inputText.trimStart().startsWith('/') ? null : pickedImage?.image
  const canSend = !savingBlocksSend && !readingImage && (!messageImage || acceptsImage)
    && (inputText.trim().length > 0 || Boolean(messageImage))
  const handleSendOrStop = useCallback(async () => {
    if (stopping) {
      await cancelGeneration()
      return
    }
    if (!canSend) return
    const text = inputText
    setPreviewFormat(false)
    setInputText('')
    if (messageImage) {
      setPickedImage(null)
      await sendMessage(text, [messageImage])
    } else await sendMessage(text)
  }, [stopping, canSend, inputText, messageImage, sendMessage, cancelGeneration, setInputText])

  /** 键盘事件：Enter 发送，Shift+Enter 换行 */
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    // / 或 @ 菜单打开时，由菜单组件处理键盘事件
    if (showSlashMenu || showMentionMenu) {
      if (['ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) {
        return // 让菜单组件通过 window 事件处理
      }
      if (e.key === 'Escape') {
        setShowSlashMenu(false)
        setShowMentionMenu(false)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSendOrStop()
    }
  }

  return (
    <div
      // 输入框或菜单触发器获得焦点时，共用输入容器的边框反馈。
      className="nf-agent-composer relative flex flex-col gap-0 p-2"
    >
      {pickedImage && <div className="flex min-w-0 items-center gap-1 px-2 text-xs text-[var(--color-text-secondary)]">
        <span className="truncate" title={pickedImage.name}>{pickedImage.name}</span>
        <Button type="button" variant="ghost" size="icon" aria-label={t('agent.removeImage')} title={t('agent.removeImage')}
          onClick={() => { setPickedImage(null); setImageReadFailed(false); textareaRef.current?.focus() }}><X size={14} aria-hidden="true" /></Button>
      </div>}
      {(imageReadFailed || (pickedImage && !acceptsImage)) && <p role="alert" className="px-2 text-xs text-[var(--color-error)]">
        {t(imageReadFailed ? 'agent.imageReadFailed' : 'agent.imageUnsupported')}
      </p>}
      {/* 输入区域 — 同时是 @提及 / 斜杠命令 / 文件选择三个辅助菜单的定位锚点
          （三个菜单渲染在本容器内部，各自用 useFloatingPosition 算 fixed 坐标） */}
      <div className="relative w-full" ref={inputAreaRef}>
          <textarea
            hidden={previewFormat && !!inputText.trim()}
            ref={textareaRef}
            value={inputText}
            onChange={e => handleInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('agent.placeholder')}
            aria-label={t('agent.placeholder')}
            rows={1}
            className="nf-agent-composer-field w-full resize-none bg-transparent px-2 py-2 text-xs leading-relaxed outline-none"
          />
          {previewFormat && !!inputText.trim() && <div className="allow-select max-h-36 overflow-auto px-2 py-2 text-xs"><MarkdownContent content={inputText} document /></div>}

        {/* 三个辅助菜单：一律浮在整个窗口之上（useFloatingPosition 以输入区容器为锚点计算坐标） */}
        {showSlashMenu && (
          <SlashCommandMenu
            query={slashQuery}
            onSelect={handleSlashSelect}
            onClose={() => setShowSlashMenu(false)}
            anchorRef={inputAreaRef}
          />
        )}
        {showMentionMenu && (
          <MentionMenu
            query={mentionQuery}
            onSelect={handleMentionSelect}
            onClose={() => setShowMentionMenu(false)}
            anchorRef={inputAreaRef}
          />
        )}
        {showFilePicker && (
          <div ref={filePickerRef}>
            <FilePickerMenu
              onSelect={handleFileSelect}
              onClose={() => setShowFilePicker(false)}
              anchorRef={inputAreaRef}
            />
          </div>
        )}
      </div>

      {/* 底部工具栏 */}
      <div className="flex items-center justify-between gap-1 px-1 mt-0.5">

        {/* 左侧工具按钮组 */}
        <div className="flex items-center gap-0.5 min-w-0 flex-1">

          <input hidden type="file" ref={imageField} accept="image/png,image/jpeg,image/webp" onChange={event => {
            readImage(event.currentTarget.files?.[0])
            event.currentTarget.value = ''
          }} />
          {acceptsImage && <Button type="button" variant="ghost" size="icon" disabled={readingImage || generating || savingCompaction}
            aria-label={t('agent.addImage')} title={t('agent.addImage')} onClick={() => imageField.current?.click()}>
            <ImagePlus size={14} aria-hidden="true" />
          </Button>}

          <MarkdownFormatMenu compact disabled={previewFormat && !!inputText.trim()} onFormat={format => {
            if (textareaRef.current) formatTextarea(textareaRef.current, format)
          }} />
          {!!inputText.trim() && <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-pressed={previewFormat}
            aria-label={t(previewFormat ? 'action.edit' : 'editor.markdownPreview')} title={t(previewFormat ? 'action.edit' : 'editor.markdownPreview')}
            onClick={() => setPreviewFormat(value => !value)}><FileText size={13} aria-hidden="true" /></Button>}
          {/* + 添加上下文（菜单必须包裹在 contextRef 内——否则点击菜单项时
              mousedown 被 useOutsideClick 判定为外部点击并卸载菜单，
              浏览器不再派发 click，菜单项 onClick 永不执行） */}
          <div ref={contextRef} className="relative">
            <ToolbarIconBtn
              title={t('tip.addContext')}
              onClick={() => {
                setShowModelThinkingMenu(false)
                setShowFilePicker(false)
                setShowCommands(false)
                setShowContextMenu(v => !v)
              }}
            >
              <Plus size={14} />
            </ToolbarIconBtn>

            {/* 上下文菜单（+ 按钮弹出） */}
            {showContextMenu && (
              <PopoverSurface
                ref={contextMenuRef}
                className="py-1"
                style={{ width: 240, maxWidth: 'calc(100vw - 32px)' }}
              >
                <div className="text-micro px-3 pb-1 pt-1" style={{ color: 'var(--color-text-muted)' }}>
                  {t('tip.addContext')}
                </div>
                {/* 可视化添加文件：打开文件选择器，选择后以 @路径 追加到输入框 */}
                <MenuItem icon={<FileText size={13} />} label={t('agent.addFile')} onClick={() => {
                  setShowContextMenu(false)
                  setShowCommands(false)
                  setShowFilePicker(true)
                }} />
                <MenuItem icon={<AtSign size={13} />} label={t('agent.atMention')} onClick={() => {
                  setShowContextMenu(false)
                  setShowCommands(false)
                  // 插入 @ 字符并触发 MentionMenu（handleInputChange 与 setInputText 用同源值，
                  // 避免闭包旧值在连续点击时丢字符）
                  const next = inputText + '@'
                  setInputText(next)
                  handleInputChange(next)
                  textareaRef.current?.focus()
                }} />
                {/* 工作流命令：原地展开（不关闭菜单），列表按来源分组，内容高度变化由
                    useFloatingPosition 的 ResizeObserver 重新定位 */}
                <MenuItem
                  icon={<Workflow size={13} />}
                  label={t('agent.workflowCmd')}
                  trailing={
                    <ChevronDown
                      size={12}
                      strokeWidth={1.5}
                      className="flex-shrink-0 transition-transform duration-150 motion-reduce:transition-none"
                      style={{
                        color: 'var(--color-text-muted)',
                        transform: showCommands ? 'rotate(180deg)' : undefined,
                      }}
                    />
                  }
                  onClick={() => setShowCommands(v => !v)}
                />
                {showCommands && (() => {
                  const commands = getAllSlashCommands()
                  const builtin = commands.filter(c => c.source === 'builtin_command')
                  const skills = commands.filter(c => c.source === 'skill')
                  const selectCommand = (cmd: SlashCommand) => {
                    setShowContextMenu(false)
                    setShowCommands(false)
                    handleSlashSelect(cmd)
                  }
                  return (
                    <div
                      style={{
                        maxHeight: 240,
                        overflowY: 'auto',
                        marginTop: 4,
                        paddingTop: 4,
                        borderTop: '1px solid var(--color-border)',
                      }}
                    >
                      {builtin.length > 0 && (
                        <>
                          <div className="text-micro px-3 py-1" style={{ color: 'var(--color-text-muted)' }}>
                            {t('agent.commandsBuiltin')}
                          </div>
                          {builtin.map(cmd => (
                            <CommandMenuItem key={cmd.name} command={cmd} onSelect={selectCommand} />
                          ))}
                        </>
                      )}
                      {skills.length > 0 && (
                        <>
                          <div className="text-micro px-3 py-1" style={{ color: 'var(--color-text-muted)' }}>
                            {t('agent.commandsSkills')}
                          </div>
                          {skills.map(cmd => (
                            <CommandMenuItem key={cmd.name} command={cmd} onSelect={selectCommand} />
                          ))}
                        </>
                      )}
                    </div>
                  )
                })()}
              </PopoverSurface>
            )}
          </div>

          {/* 模型 + 思考等级合并入口：模型按对话选择，思考等级全局共用。
              触发器 = 模型名（truncate）+ 当前档位徽章，不再用「·」拆分两段 meta。 */}
          <div ref={modelThinkingRef} className="relative min-w-0 flex-1">
            <button
              type="button"
              aria-expanded={showModelThinkingMenu}
              onClick={() => {
                setShowContextMenu(false)
                setShowFilePicker(false)
                setShowModelThinkingMenu(v => !v)
              }}
              className="flex items-center gap-1.5 py-1 pl-1 pr-1.5 rounded-md text-xs min-w-0 transition-colors"
              style={{
                color: 'var(--color-text-secondary)',
                opacity: 0.75,
                // 与旧模型触发器同一条约束：button 即使 display:flex 也是 shrink-to-fit，
                // 固定宽度会顶出窄面板；min(...) 兜住上限，模型名再靠 truncate 收进剩余空间
                maxWidth: 'min(220px, 100%)',
              }}
              onMouseEnter={e => {
                e.currentTarget.style.backgroundColor = 'var(--color-hover)'
                e.currentTarget.style.opacity = '1'
              }}
              onMouseLeave={e => {
                e.currentTarget.style.backgroundColor = 'transparent'
                e.currentTarget.style.opacity = '0.75'
              }}
            >
              {/* min-w-0 + truncate：flex item 默认 min-width:auto 不收缩到内容以下，
                  只写 truncate 时模型名会顶出容器（俄语下实测 71px 容器装 98px 内容） */}
              <span className="truncate select-none min-w-0">
                {currentModel?.name ?? (chatModels.length === 0 ? t('statusbar.noModel') : t('agent.selectModel'))}
              </span>
              <Badge variant="muted" className="gap-1 px-1.5 font-normal flex-shrink-0">
                <ThinkingLevelIcon level={levelSpec.id} />
                {t(levelSpec.labelKey)}
              </Badge>
              <ChevronDown size={12} strokeWidth={1.5} className="flex-shrink-0 opacity-60" />
            </button>

            {/* 合并弹窗：上半「本对话模型」（按会话），下半「全局思考等级」（全局共用） */}
            {showModelThinkingMenu && (
              <PopoverSurface
                ref={modelThinkingPopover}
                className="nf-model-thinking-popover py-1"
                style={{ width: 260, maxWidth: 'calc(100vw - 32px)' }}
              >
                <div className="text-micro px-3 py-1" style={{ color: 'var(--color-text-muted)' }}>
                  {t('agent.modelSectionTitle')}
                </div>
                <div className="max-h-32 overflow-y-auto">
                  {chatModels.length === 0 ? (
                    <div className="px-3 py-2 text-xs" style={{ color: 'var(--color-text-muted)' }}>
                      {t('agent.noModel')}
                    </div>
                  ) : chatModels.map(model => (
                      <MenuItem
                        key={model.id}
                        label={model.name}
                        selected={model.id === currentModelId}
                        trailing={model.provider && (
                          <Badge variant="muted" className="px-1.5 font-normal flex-shrink-0">
                            {model.provider}
                          </Badge>
                        )}
                        onClick={() => {
                          setModelId(model.id)
                          setShowModelThinkingMenu(false)
                        }}
                      />
                  ))}
                </div>

                <div style={{ borderTop: '1px solid var(--color-border)', margin: '4px 0' }} />

                <div className="text-micro px-3 pb-1" style={{ color: 'var(--color-text-muted)' }}>
                  {t('agent.thinkingGlobalTitle')}
                </div>
                <div className="px-3">
                  <ThinkingLevelSlider value={level} onChange={setLevel} showDescription />
                </div>
                <div className="px-3 pt-1 text-micro" style={{ color: 'var(--color-text-muted)' }}>
                  {t('agent.thinkingGlobalHint')}
                </div>
              </PopoverSurface>
            )}
          </div>
        </div>

        {/* 右侧：发送/停止 */}
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={handleSendOrStop}
            disabled={!stopping && !canSend}
            className="nf-agent-send grid size-8 place-items-center rounded-lg"
            data-generating={stopping || undefined}
            title={stopping ? t('agent.stopGen') : t('agent.sendMsg')}
            aria-label={stopping ? t('agent.stopGen') : t('agent.sendMsg')}
          >
            {stopping ? (
              <Square size={10} fill="currentColor" />
            ) : (
              <ArrowRight size={13} strokeWidth={2.5} />
            )}
          </button>
        </div>
      </div>
    </div>
  )
}

// ===== 子组件 =====

/** `+` 菜单里的工作流命令行：`/name` + 显示名 + 描述（点击走既有的 handleSlashSelect 语义） */
function CommandMenuItem({
  command,
  onSelect,
}: {
  command: SlashCommand
  onSelect: (command: SlashCommand) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(command)}
      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)]"
      style={{ color: 'var(--color-text)', backgroundColor: 'transparent' }}
      onMouseEnter={e => {
        e.currentTarget.style.backgroundColor = 'var(--color-hover)'
      }}
      onMouseLeave={e => {
        e.currentTarget.style.backgroundColor = 'transparent'
      }}
    >
      <span className="flex-shrink-0" style={{ color: 'var(--color-accent)' }}>
        {command.source === 'skill' ? <Sparkles size={13} /> : <Zap size={13} />}
      </span>
      <span className="flex-1 min-w-0">
        <span className="flex items-baseline gap-1.5 min-w-0">
          <span className="font-medium flex-shrink-0">/{command.name}</span>
          <span className="text-micro truncate" style={{ color: 'var(--color-text-muted)' }}>
            {command.displayName}
          </span>
        </span>
        <span className="block text-micro truncate" style={{ color: 'var(--color-text-muted)' }}>
          {command.description}
        </span>
      </span>
    </button>
  )
}

/** 工具栏图标按钮 */
function ToolbarIconBtn({
  children,
  title,
  onClick,
}: {
  children: React.ReactNode
  title: string
  onClick?: () => void
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      className="flex items-center justify-center p-1 rounded-full transition-colors"
      style={{ color: 'var(--color-text-secondary)', opacity: 0.75 }}
      onMouseEnter={e => {
        e.currentTarget.style.backgroundColor = 'var(--color-hover)'
        e.currentTarget.style.opacity = '1'
      }}
      onMouseLeave={e => {
        e.currentTarget.style.backgroundColor = 'transparent'
        e.currentTarget.style.opacity = '0.75'
      }}
    >
      {children}
    </button>
  )
}
