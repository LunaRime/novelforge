import { dialog, nativeImage } from 'electron'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { validatedDesign, type CoverCommand, type CoverDesign, type CoverResult } from '../../src/shared/cover-design'
import { imageLimit } from '../services/artwork-comfy'
import type { artworkStore } from '../services/artwork-store'

type Covers = ReturnType<typeof artworkStore>['covers']

/** 在解码前拦截伪造的画幅，导入与合成图都由主进程去掉原始文件元数据。 */
function decode(bytes: Buffer, target?: CoverDesign) {
  if (bytes.length < 33 || bytes.length > 25_000_000 || bytes.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452') throw new Error('invalid')
  const w = bytes.readUInt32BE(16)
  const h = bytes.readUInt32BE(20)
  if (!w || !h || w > 4096 || h > 4096 || w * h > 6_000_000 || (target && (target.width !== w || target.height !== h))) throw new Error('invalid')
  const image = nativeImage.createFromBuffer(bytes)
  const size = image.getSize()
  if (image.isEmpty() || size.width !== w || size.height !== h) throw new Error('invalid')
  return image
}

export async function coverCommand(covers: Covers, cmd: CoverCommand, current: () => void): Promise<CoverResult> {
  switch (cmd.action) {
    case 'list': return covers.list()
    case 'import': {
      const choice = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'PNG', extensions: ['png'] }] })
      if (choice.canceled || !choice.filePaths[0]) throw new Error('cancel')
      const path = choice.filePaths[0]
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size > imageLimit) throw new Error('size')
      const bytes = await readFile(path)
      current()
      const png = decode(bytes).toPNG()
      if (png.length > imageLimit) throw new Error('size')
      return { versions: [], base: covers.importBase(png), image: png.toString('base64') }
    }
    case 'base': {
      const png = covers.base(cmd.hash)
      decode(png)
      return { versions: [], base: cmd.hash, image: png.toString('base64') }
    }
    case 'save': {
      const d = validatedDesign(cmd.design)
      if (!(cmd.png instanceof Uint8Array) || cmd.png.byteLength > 25_000_000) throw new Error('invalid')
      const image = decode(Buffer.from(cmd.png), d)
      const bytes = d.format === 'png' ? image.toPNG() : image.toJPEG(d.quality)
      const size = nativeImage.createFromBuffer(bytes).getSize()
      if (size.width !== d.width || size.height !== d.height) throw new Error('invalid')
      const saved = covers.save(d, bytes)
      return { ...covers.list(), saved }
    }
    case 'adopt':
      covers.adopt(cmd.id)
      return covers.list()
    case 'preview':
      return { versions: [], image: covers.frozen(cmd.id).bytes.toString('base64') }
    case 'export': {
      // 只导出所选版本已核验的原始成品，字体或工作台主题变化不触发重绘。
      const { version, bytes } = covers.frozen(cmd.id)
      const { width, height, format } = version.design
      const suffix = format === 'png' ? 'png' : 'jpg'
      const result = await dialog.showSaveDialog({ defaultPath: `cover-${width}x${height}.${suffix}`,
        filters: [{ name: format.toUpperCase(), extensions: [suffix] }] })
      if (result.canceled || !result.filePath) throw new Error('cancel')
      if (!result.filePath.toLowerCase().endsWith('.' + suffix)) throw new Error('invalid')
      current()
      await writeFile(result.filePath, bytes, { flag: 'wx' })
      return { versions: [] }
    }
    default: throw new Error('invalid')
  }
}
