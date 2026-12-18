import { useCallback, useRef, useState, type RefObject } from 'react'
import { Bold, Code, Heading, Italic, Link2, List, Quote, Strikethrough, TextCursorInput } from 'lucide-react'
import { useTranslation } from '../../hooks/useTranslation'
import { Button } from './Button'
import { ContextMenu, type ContextMenuEntry } from './ContextMenu'
import { markdownFormats, type MarkdownFormat } from './markdown-format'

const icons = { heading: Heading, bold: Bold, italic: Italic, strike: Strikethrough, quote: Quote, list: List, code: Code, link: Link2 }

export default function MarkdownFormatMenu({ onFormat, compact, disabled, fieldMenu }: {
  fieldMenu?: {
    target: RefObject<HTMLTextAreaElement | null>
    open: boolean
    toggle: () => void
    close: () => void
    extras: ContextMenuEntry[]
    position?: { x: number; y: number }
  }
  onFormat: (format: MarkdownFormat) => void
  compact?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const anchor = useRef<HTMLButtonElement>(null)
  const [localOpen, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const open = fieldMenu?.open ?? localOpen
  const label = t(fieldMenu ? 'editor.moreMarkdown' : 'editor.markdownTools')
  return <>
    <Button ref={anchor} type="button" size={compact ? 'icon' : 'sm'} variant="ghost" title={label} aria-label={label}
      aria-haspopup="menu" aria-expanded={open} active={open} disabled={disabled}
      onMouseDown={event => event.preventDefault()} onClick={fieldMenu?.toggle ?? (() => setOpen(value => !value))}>
      <TextCursorInput size={15} aria-hidden="true" />{!compact && 'Markdown'}
    </Button>
    {open && !disabled && <ContextMenu anchor={anchor} escapeTarget={fieldMenu?.target} pointer={fieldMenu?.position} label={label} onClose={fieldMenu?.close ?? close} items={[...markdownFormats.map(([id, key]) => {
      const Icon = icons[id]
      return { key: id, label: t(key), icon: <Icon size={14} aria-hidden="true" />, onClick: () => onFormat(id) }
    }), ...(fieldMenu?.extras ?? [])]} />}
  </>
}
