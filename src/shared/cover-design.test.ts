import { expect, it } from 'vitest'
import { coverCrop, newCover, validatedDesign } from './cover-design'

it('封面等比裁切，缩放和平移到边界时不露底', () => {
  const d = newCover()
  expect(coverCrop(d, 1200, 1200)).toEqual({ x: 200, y: 0, w: 800, h: 1200 })
  expect(coverCrop({ ...d, zoom: 200, panX: 100, panY: 0 }, 1200, 1200)).toEqual({ x: 800, y: 0, w: 400, h: 600 })
})

it('排版仅保留白名单字段，拒绝超大画布、路径、超限文本与非预期字体', () => {
  const d = { ...newCover(), base: 'a'.repeat(64) }
  expect(validatedDesign({ ...d, extra: 'drop' } as typeof d)).toEqual(d)
  for (const invalid of [{ width: 2400, height: 3200 }, { width: 1200 }, { maxKiB: 0 }, { zoom: 99 }, { base: '../' }]) {
    expect(() => validatedDesign({ ...d, ...invalid })).toThrow('invalid')
  }
  for (const change of [{ font: 'url()' }, { text: '字'.repeat(121) }, { size: 900 }]) {
    expect(() => validatedDesign({ ...d, layers: { ...d.layers, title: { ...d.layers.title, ...change } } } as typeof d)).toThrow('invalid')
  }
})
