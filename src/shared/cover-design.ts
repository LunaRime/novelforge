export const coverLayers = ['title', 'subtitle', 'author'] as const
export const coverFonts = ['serif', 'sans', 'kai'] as const
export type LayerName = typeof coverLayers[number]
export type FontName = typeof coverFonts[number]
export interface CoverLayer {
  text: string
  font: FontName
  size: number
  x: number
  y: number
  ink: 'light' | 'dark'
}
export interface CoverDesign {
  base: string
  layers: Record<LayerName, CoverLayer>
  width: number
  height: number
  format: 'png' | 'jpeg'
  maxKiB: number
  quality: number
  margin: number
  zoom: number
  panX: number
  panY: number
}
export interface CoverVersion {
  id: string
  design: CoverDesign
  hash: string
  bytes: number
  created: number
}
export type CoverCommand =
  | { action: 'list' | 'import' }
  | { action: 'base'; hash: string }
  | { action: 'save'; design: CoverDesign; png: Uint8Array }
  | { action: 'adopt' | 'export' | 'preview'; id: string }
export interface CoverResult {
  versions: CoverVersion[]
  current?: string
  base?: string
  image?: string
  saved?: string
}

export function newCover(): CoverDesign {
  const layer = (size: number, y: number): CoverLayer => ({ text: '', font: 'serif', size, x: 50, y, ink: 'light' })
  return { base: '', layers: { title: layer(11, 22), subtitle: layer(4, 36), author: layer(5, 87) },
    width: 800, height: 1200, format: 'png', quality: 90, maxKiB: 5120, margin: 6, zoom: 100, panX: 50, panY: 50 }
}

const between = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max

/** 百分比相对画布，改尺寸保留构图。存储时只收录约定字段。 */
export function validatedDesign(d: CoverDesign): CoverDesign {
  if (!/^[a-f0-9]{64}$/.test(d.base) || !between(d.width, 128, 2400) || !between(d.height, d.width + 1, 3200)
    || d.width * d.height > 6_000_000 || !between(d.maxKiB, 1, 10240) || !between(d.quality, 40, 100)
    || !between(d.margin, 0, 20) || !between(d.zoom, 100, 300) || !between(d.panX, 0, 100) || !between(d.panY, 0, 100)
    || (d.format !== 'png' && d.format !== 'jpeg')) throw new Error('invalid')
  const layers = newCover().layers
  for (const key of coverLayers) {
    const { text, font, size, x, y, ink } = d.layers[key]
    if (typeof text !== 'string' || text.length > 120 || !coverFonts.includes(font) || !['light', 'dark'].includes(ink)
      || !between(size, 2, 25) || !between(x, 0, 100) || !between(y, 0, 100)) throw new Error('invalid')
    layers[key] = { text, font, size, x, y, ink }
  }
  const { base, width, height, format, maxKiB, quality, margin, zoom, panX, panY } = d
  return { base, layers, width, height, format, maxKiB, quality, margin, zoom, panX, panY }
}

/** 等比铺满后按溢出量平移，边缘位置不露空白。 */
export function coverCrop(d: CoverDesign, width: number, height: number) {
  const scale = Math.max(d.width / width, d.height / height) * d.zoom / 100
  const w = d.width / scale
  const h = d.height / scale
  return { x: (width - w) * d.panX / 100, y: (height - h) * d.panY / 100, w, h }
}
