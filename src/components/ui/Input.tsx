import * as React from 'react'
import { ChevronUp, ChevronDown } from 'lucide-react'
import { cn } from '../../lib/utils'
import { t } from '../../shared/locale'

/**
 * 通用 Input 组件
 *
 * type="number" 时自动启用步进箭头（隐藏原生 spinner）：
 * - 编辑中允许清空输入框（不会阻止删除操作）
 * - 失焦时若为空值，自动恢复为 min 属性值（若设置）或 "0"
 * - 步进按钮与数值框并排，遵循 min/max/step 约束
 */
const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type, onBlur, onChange, onFocus, disabled, min, max, step, value, style, ...props }, ref) => {
    const isNumber = type === 'number'
    const inputRef = React.useRef<HTMLInputElement>(null)

    // 合并外部 ref
    React.useImperativeHandle(ref, () => inputRef.current!, [])

    const dispatch = (newVal: string) => {
      const el = inputRef.current
      if (!el) return
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      nativeSet?.call(el, newVal)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }

    const handleBlur: React.FocusEventHandler<HTMLInputElement> = (e) => {
      if (isNumber && e.target.value === '') {
        const fallback = min != null ? String(min) : '0'
        dispatch(fallback)
      }
      onBlur?.(e)
    }

    const stepVal = typeof step === 'number' ? step : 1
    const maxNum = max != null ? Number(max) : null
    const minNum = min != null ? Number(min) : null
    const increment = () => {
      if (disabled || !isNumber) return
      const current = Number(inputRef.current?.value) || 0
      const next = current + stepVal
      if (maxNum != null && next > maxNum) return
      dispatch(String(next))
    }
    const decrement = () => {
      if (disabled || !isNumber) return
      const current = Number(inputRef.current?.value) || 0
      const next = current - stepVal
      if (minNum != null && next < minNum) return
      dispatch(String(next))
    }

    const inputCls = cn(
      'flex h-7 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-panel)] px-2.5 py-1 text-xs text-[var(--color-text)]',
      'placeholder:text-[var(--color-text-muted)]',
      'transition-all duration-(--duration-control) ease-out',
      'focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)] focus:ring-offset-1 focus:ring-offset-[var(--color-bg)]',
      'focus:border-[var(--color-accent)]',
      'hover:border-[var(--color-text-muted)]',
      'disabled:cursor-not-allowed disabled:opacity-50',
    )

    if (!isNumber) {
      return (
        <input
          type={type}
          ref={inputRef}
          value={value}
          onChange={onChange}
          onBlur={handleBlur}
          onFocus={onFocus}
          disabled={disabled}
          className={cn(inputCls, className)}
          style={style}
          {...props}
        />
      )
    }

    // 数字框与步进器各占真实宽度，窄字段也不会让箭头盖住数值。
    return (
      <div className={cn('nf-number-input flex h-7 min-w-0 items-stretch overflow-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-panel)] focus-within:border-[var(--color-accent)] focus-within:ring-1 focus-within:ring-[var(--color-focus-ring)]', className)} style={style}>
        <input
          type="number"
          ref={inputRef}
          value={value}
          onChange={onChange}
          onBlur={handleBlur}
          onFocus={onFocus}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          className={cn(
            'h-full min-w-0 flex-1 bg-transparent px-2 text-xs text-[var(--color-text)] outline-none placeholder:text-[var(--color-text-muted)] disabled:opacity-50',
            '[appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none',
          )}
          {...props}
        />
        <div className="flex w-5 shrink-0 flex-col border-s border-[var(--color-border)]">
          <button
            type="button"
            className={cn(
              'grid min-h-0 flex-1 place-items-center enabled:cursor-pointer enabled:hover:bg-[var(--color-hover)] disabled:opacity-50',
            )}
            disabled={disabled}
            onClick={increment}
            tabIndex={-1}
            aria-label={t('input.increase')}
          >
            <ChevronUp size={10} style={{ color: 'var(--color-text-muted)' }} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={cn(
              'grid min-h-0 flex-1 place-items-center enabled:cursor-pointer enabled:hover:bg-[var(--color-hover)] disabled:opacity-50',
            )}
            disabled={disabled}
            onClick={decrement}
            tabIndex={-1}
            aria-label={t('input.decrease')}
          >
            <ChevronDown size={10} style={{ color: 'var(--color-text-muted)' }} strokeWidth={2} />
          </button>
        </div>
      </div>
    )
  }
)
Input.displayName = 'Input'

export { Input }
