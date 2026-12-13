import { expect, it } from 'vitest'
import { captureExcerpt, locateExcerpt } from './artwork'

it('按 UTF-16 保存工作快照，改稿后拒绝重复、删除及上下文不符的引句', async () => {
  const text = '🌊岸边落雨。'
  const anchor = await captureExcerpt(text, 4, 6, 'vela://draft/1', 1, true)
  expect(anchor.quote).toBe('落雨')
  expect(locateExcerpt(anchor, text, anchor.revision)).toBe(4)
  expect(locateExcerpt(anchor, '前文' + text, 'next')).toBe(6)
  for (const changed of [text + '落雨', '岸边', '桥下落雨。']) expect(locateExcerpt(anchor, changed, 'next')).toBeNull()
})
