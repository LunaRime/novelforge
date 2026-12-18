import { describe, expect, it } from 'vitest'
import { clampZoom } from './theme-store'
import { clampProseSize } from './editor-prefs-store'

describe('显示偏好边界', () => {
  it('限制缩放并清除无效值', () => {
    expect([0, 1.15001, 2, NaN, Infinity].map(clampZoom)).toEqual([0.7, 1.15, 1.5, 1, 1])
  })
  it('正文字号取整并保留旧档位', () => {
    expect([1, 17, 18, 21.6, 50, NaN].map(clampProseSize)).toEqual([14, 17, 18, 22, 28, 17])
  })
})
