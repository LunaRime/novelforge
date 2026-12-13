import { beforeEach, expect, it, vi } from 'vitest'
import { newCover } from '../../src/shared/cover-design'
import { coverCommand } from './artwork-cover'

const { decode, choose } = vi.hoisted(() => ({ decode: vi.fn(), choose: vi.fn() }))
vi.mock('electron', () => ({ nativeImage: { createFromBuffer: decode }, dialog: { showSaveDialog: choose } }))

const design = { ...newCover(), base: 'a'.repeat(64) }
const png = Buffer.alloc(40)
Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png)
png.writeUInt32BE(800, 16)
png.writeUInt32BE(1200, 20)
const image = { isEmpty: () => false, getSize: () => ({ width: 800, height: 1200 }),
  toJPEG: vi.fn(() => Buffer.from('jpeg')), toPNG: vi.fn(() => Buffer.from('png')) }
const covers = { save: vi.fn(() => 'version'), list: () => ({ versions: [], current: undefined }),
  base: vi.fn(), frozen: vi.fn(), adopt: vi.fn(), importBase: vi.fn() }
beforeEach(() => {
  vi.clearAllMocks()
  decode.mockReturnValue(image)
})

it('画幅不一致时在解码前拦截，解码失败不产生版本', async () => {
  await expect(coverCommand(covers, { action: 'save', design: { ...design, width: 700 }, png }, vi.fn())).rejects.toThrow('invalid')
  expect(decode).not.toHaveBeenCalled()
  decode.mockReturnValueOnce({ ...image, isEmpty: () => true })
  await expect(coverCommand(covers, { action: 'save', design, png }, vi.fn())).rejects.toThrow('invalid')
  expect(covers.save).not.toHaveBeenCalled()
})

it('JPEG 按所选质量编码，导出路径确认后重新核对项目连接', async () => {
  const jpeg = { ...design, format: 'jpeg' as const, quality: 72 }
  const result = await coverCommand(covers, { action: 'save', design: jpeg, png }, vi.fn())
  expect(image.toJPEG).toHaveBeenCalledWith(72)
  expect(covers.save).toHaveBeenCalledWith(jpeg, Buffer.from('jpeg'))
  expect(result.saved).toBe('version')
  covers.frozen.mockReturnValue({ version: { design: jpeg }, bytes: Buffer.from('jpeg') })
  choose.mockResolvedValueOnce({ filePath: 'wrong.png' }).mockResolvedValueOnce({ filePath: 'cover.jpg' })
  await expect(coverCommand(covers, { action: 'export', id: 'version' }, vi.fn())).rejects.toThrow('invalid')
  await expect(coverCommand(covers, { action: 'export', id: 'version' }, () => { throw new Error('stale') })).rejects.toThrow('stale')
})
