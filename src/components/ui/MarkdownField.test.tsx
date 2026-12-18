// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import MarkdownField from './MarkdownField'
import { t } from '../../shared/locale'

let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function Form() {
  const [value, setValue] = useState('林澈与雨')
  return <>
    <MarkdownField compact value={value} onChange={e => setValue(e.target.value)} />
    <MarkdownField compact value="旧稿" onChange={() => {}} />
    <MarkdownField compact readOnly value="只读" />
  </>
}

const menu = () => document.querySelector('[role=menu]')
const open = (field: HTMLTextAreaElement) => act(() => {
  field.focus()
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }))
})
const bold = () => act(() => {
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].find(b => b.textContent?.includes(t('editor.bold')))
  expect(item).toBeTruthy()
  item!.click()
})

it('闲置不显示工具，键盘只格式化当前选区，Esc 返回宿主，离开后清理入口', () => {
  act(() => root.render(<Form />))
  const [first, second, last] = document.querySelectorAll('textarea')
  expect(document.querySelectorAll('button')).toHaveLength(0)
  first.setSelectionRange(0, 2)
  open(first)
  bold()
  expect(first.value).toBe('**林澈**与雨')
  expect(second.value).toBe('旧稿')
  open(second)
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(document.activeElement).toBe(second)
  open(last)
  expect(menu()).toBeNull()
  expect(document.querySelectorAll('button')).toHaveLength(0)
})

it('输入法组合期间不截获菜单键，字段变更后旧操作失效', () => {
  const change = vi.fn()
  const render = (text: string) => act(() => root.render(<MarkdownField compact value={text} onChange={change} />))
  render('旧稿')
  const field = document.querySelector('textarea')!
  act(() => { field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
  open(field)
  expect(menu()).toBeNull()
  act(() => { field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
  open(field)
  render('新稿')
  bold()
  expect(change).not.toHaveBeenCalled()
  expect(field.value).toBe('新稿')
})

it('右键沿用浏览器命中的选区，缺少粘贴能力时保留系统菜单', () => {
  act(() => root.render(<Form />))
  const field = document.querySelector('textarea')!
  field.setSelectionRange(2, 4)
  const context = () => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 18, clientY: 30 })
    act(() => { field.dispatchEvent(event) })
    return event.defaultPrevented
  }
  expect(context()).toBe(false)
  Object.defineProperty(document, 'queryCommandSupported', { configurable: true, value: () => true })
  try {
    expect(context()).toBe(true)
    bold()
    expect(field.value).toBe('林澈**与雨**')
  } finally { Reflect.deleteProperty(document, 'queryCommandSupported') }
})

it('异步粘贴完成时已切换字段，不得将旧文本写回', async () => {
  let finish!: (value: string) => void
  const readText = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
  const insert = vi.fn(() => false)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: insert })
  try {
    act(() => root.render(<Form />))
    const [first, second] = document.querySelectorAll('textarea')
    open(first)
    act(() => {
      const items = document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')
      ;[...items].find(item => item.textContent?.includes(t('editor.textPaste')))!.click()
    })
    expect(readText).toHaveBeenCalledOnce()
    act(() => second.focus())
    await act(async () => finish('迟到的文字'))
    expect(document.activeElement).toBe(second)
    expect(insert).not.toHaveBeenCalledWith('insertText', false, '迟到的文字')
    expect(first.value).toBe('林澈与雨')
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(document, 'execCommand')
  }
})

it('只读报告仅挂载可选择的正文', () => {
  act(() => root.render(<MarkdownField readOnly value="**报告**" />))
  expect(document.querySelector('strong')?.textContent).toBe('报告')
  expect(document.querySelector('textarea,button')).toBeNull()
})
