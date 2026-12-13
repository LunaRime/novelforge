import { coverCrop, coverLayers, type CoverDesign, type FontName } from '../../shared/cover-design'

// 只加载随应用发行的字体，不从作品中的用户字段拼接资源地址。
const fontFiles = {
  serif: 'NotoSerifSC-VariableFont_wght.ttf',
  sans: 'NotoSansSC-VariableFont_wght.ttf',
  kai: 'LXGWWenKai-Regular.ttf',
}
const fonts = new Map<FontName, Promise<void>>()
function ensureFont(key: FontName) {
  const existing = fonts.get(key)
  if (existing) return existing
  const font = new FontFace('Cover-' + key, 'url("./fonts/' + fontFiles[key] + '")')
  const ready = font.load().then(face => { document.fonts.add(face) })
    .catch(() => { fonts.delete(key); throw new Error('font') })
  fonts.set(key, ready)
  return ready
}

function canvasContext(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('invalid')
  return ctx
}

/** 底图与文字分层，改笔名不会重新请求、解码或裁切底图。 */
export async function drawBase(d: CoverDesign, data: string) {
  const image = new Image()
  image.src = 'data:image/png;base64,' + data
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = d.width
  canvas.height = d.height
  const ctx = canvasContext(canvas)
  const crop = coverCrop(d, image.naturalWidth, image.naturalHeight)
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-cover-light').trim()
  ctx.fillRect(0, 0, d.width, d.height)
  ctx.drawImage(image, crop.x, crop.y, crop.w, crop.h, 0, 0, d.width, d.height)
  return canvas
}

export async function drawText(d: CoverDesign, base: HTMLCanvasElement, canvas: HTMLCanvasElement, thumb: HTMLCanvasElement, current: () => boolean) {
  const layers = coverLayers.map(k => d.layers[k]).filter(layer => layer.text.trim())
  await Promise.all(layers.map(layer => ensureFont(layer.font)))
  if (!current()) return
  const ctx = canvasContext(canvas)
  const style = getComputedStyle(document.documentElement)
  canvas.width = d.width
  canvas.height = d.height
  ctx.drawImage(base, 0, 0)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const inset = d.margin * d.width / 100
  for (const layer of layers) {
    const px = layer.size * d.width / 100
    const lines = layer.text.split('\n')
    ctx.font = px + 'px Cover-' + layer.font
    ctx.fillStyle = style.getPropertyValue('--color-cover-' + layer.ink).trim()
    const x = layer.x * d.width / 100
    const center = layer.y * d.height / 100
    for (const [i, line] of lines.entries()) {
      const y = center + (i - (lines.length - 1) / 2) * px * 1.25
      const metrics = ctx.measureText(line)
      if (x - metrics.actualBoundingBoxLeft < inset || x + metrics.actualBoundingBoxRight > d.width - inset
        || y - metrics.actualBoundingBoxAscent < inset || y + metrics.actualBoundingBoxDescent > d.height - inset) throw new Error('margin')
      ctx.fillText(line, x, y)
    }
  }
  thumb.width = 96
  thumb.height = Math.round(96 * d.height / d.width)
  canvasContext(thumb).drawImage(canvas, 0, 0, thumb.width, thumb.height)
}

export async function pngBytes(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('invalid')), 'image/png'))
  return new Uint8Array(await blob.arrayBuffer())
}
