import { useId, useRef, useState, type ComponentProps } from 'react'
import { Eye, Pencil } from 'lucide-react'
import { useTranslation } from '../../hooks/useTranslation'
import { toast } from './Toast'
import { Button } from './Button'
import MarkdownContent from './MarkdownContent'
import { Textarea } from './Textarea'
import MarkdownFormatMenu from './MarkdownFormatMenu'
import { formatTextarea } from './markdown-format'
import { cn } from '../../lib/utils'

type Props = Omit<ComponentProps<typeof Textarea>, 'value'> & {
  value: string
  startInEdit?: boolean
  compact?: boolean
}

interface Selection {
  node: HTMLTextAreaElement
  source: string
  from: number
  to: number
  position?: { x: number; y: number }
}

/** 编辑宿主保留选区、输入法和撤销栈。紧凑表单只给活动字段挂载菜单。 */
export default function MarkdownField({ value, startInEdit, compact = false, className, ref, ...props }: Props) {
  const { t } = useTranslation()
  const id = useId()
  const field = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const [active, setActive] = useState(false)
  const [selection, setSelection] = useState<Selection>()
  const [edit, setEdit] = useState<boolean>()
  const editing = edit ?? (startInEdit || compact || !value.trim())
  const writable = !props.readOnly && !props.disabled
  const open = (position?: Selection['position']) => {
    const node = field.current
    if (!node || composing.current || !writable || !editing) return
    setSelection({ node, source: node.value, from: node.selectionStart, to: node.selectionEnd, position })
  }
  const apply = (action: (node: HTMLTextAreaElement) => void) => {
    const node = field.current
    if (!selection || !node || node !== selection.node || !node.isConnected || node.value !== selection.source
      || !writable || node.matches(':disabled') || composing.current || !editing) return
    node.focus({ preventScroll: true })
    node.setSelectionRange(selection.from, selection.to)
    action(node)
  }
  const paste = async (node: HTMLTextAreaElement) => {
    if (document.execCommand?.('paste')) return
    try {
      const text = await navigator.clipboard.readText()
      // 系统剪贴板异步返回前可能切换选区、焦点、文档或权限。
      if (!text || !selection || document.activeElement !== node || field.current !== node || !node.isConnected
        || node.value !== selection.source || node.selectionStart !== selection.from || node.selectionEnd !== selection.to
        || node.readOnly || node.matches(':disabled') || composing.current) return
      if (node.maxLength >= 0 && node.value.length - selection.to + selection.from + text.length > node.maxLength) return
      if (!document.execCommand('insertText', false, text)) toast.error(t('editor.clipboardFailed'))
    } catch { toast.error(t('editor.clipboardFailed')) }
  }
  const switchView = () => {
    setEdit(!editing)
    requestAnimationFrame(() => {
      const target = editing ? document.getElementById(id) : field.current
      target?.focus({ preventScroll: true })
    })
  }
  const tools = writable && editing && (!compact || active || selection) && <MarkdownFormatMenu compact
    onFormat={format => apply(node => formatTextarea(node, format))}
    fieldMenu={{
      target: field, open: !!selection, position: selection?.position,
      toggle: () => selection ? setSelection(undefined) : open(),
      close: () => setSelection(undefined),
      extras: [
        { key: 'divider', type: 'divider' },
        { key: 'preview', label: t('editor.markdownPreview'), onClick: () => apply(switchView) },
        { key: 'undo', label: t('action.undoShort'), onClick: () => apply(() => document.execCommand?.('undo')) },
        { key: 'cut', label: t('editor.textCut'), onClick: () => apply(() => document.execCommand?.('cut')) },
        { key: 'copy', label: t('action.copy'), onClick: () => apply(() => document.execCommand?.('copy')) },
        { key: 'paste', label: t('editor.textPaste'), disabled: !navigator.clipboard?.readText && !document.queryCommandSupported?.('paste'), onClick: () => apply(paste) },
        { key: 'all', label: t('editor.textSelectAll'), onClick: () => apply(node => node.select()) },
      ],
    }} />
  return (
    <div className="relative min-w-0 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-editor-bg)]"
      onFocus={() => setActive(true)} onBlur={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setActive(false)
      }}>
      {writable && (!compact || !editing) && <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-2 py-1">
        <span>{tools}</span>
        <Button type="button" size="sm" variant="ghost" aria-controls={id} onClick={switchView}>
          {editing ? <Eye size={14} /> : <Pencil size={14} />}
          {t(editing ? 'editor.markdownPreview' : 'action.edit')}
        </Button>
      </div>}
      <div id={id} tabIndex={-1}>
        {(editing || writable) && <div hidden={!editing}>
          <Textarea {...props} ref={node => {
            field.current = node
            if (typeof ref === 'function') ref(node)
            else if (ref) ref.current = node
          }} value={value} onChange={event => {
            setEdit(true)
            setSelection(undefined)
            props.onChange?.(event)
          }} onCompositionStart={event => {
            composing.current = true
            props.onCompositionStart?.(event)
          }} onCompositionEnd={event => {
            composing.current = false
            props.onCompositionEnd?.(event)
          }} onKeyDown={event => {
            props.onKeyDown?.(event)
            if (!writable || composing.current || event.nativeEvent.isComposing || event.defaultPrevented) return
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault()
              open()
            }
          }} onContextMenu={event => {
            props.onContextMenu?.(event)
            // 浏览器不允许粘贴时留给系统菜单，格式命令仍可用按钮和键盘访问。
            if (event.defaultPrevented || !writable || composing.current
              || (!navigator.clipboard?.readText && !document.queryCommandSupported?.('paste'))) return
            event.preventDefault()
            const node = event.currentTarget
            node.focus({ preventScroll: true })
            // 选区外的右键命令使用指针落点，选区内保持整段选中。
            const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY)
            if (caret?.offsetNode === node && (caret.offset < node.selectionStart || caret.offset >= node.selectionEnd)) {
              node.setSelectionRange(caret.offset, caret.offset)
            }
            open({ x: event.clientX, y: event.clientY })
          }} className={cn('rounded-none border-0 focus:ring-inset', className, compact && writable && 'pr-10')} />
        </div>}
        {compact && tools && <div className="absolute right-1 top-1">{tools}</div>}
        {!editing && (value.trim()
          ? <div className="allow-select max-h-96 overflow-auto px-4 py-3 text-sm"><MarkdownContent content={value} document /></div>
          : <p className="px-4 py-3 text-sm text-[var(--color-text-muted)]">{props.placeholder}</p>)}
      </div>
    </div>
  )
}
