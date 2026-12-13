import { expect, it, vi } from 'vitest'
import { finalized } from './publication-outbox'
import type { MemorySourceReader } from './memory-source-reader'

function source() {
  const accepted = { sourceEventSeq: 1, storySeq: 1, kind: 'accepted', revisionId: 'v1' }
  const second = { ...accepted, storySeq: 2, sourceEventSeq: 2 }
  const readCurrent = vi.fn(async () => '正文')
  const reader = {
    reconcile: vi.fn().mockResolvedValueOnce({ next: 200 }).mockResolvedValue({ next: null }),
    listChanges: vi.fn().mockResolvedValue([accepted, second]),
    publicationTitle: async (chapter: number) => '标题' + chapter,
    readCurrent,
  }
  return { reader: reader as unknown as MemorySourceReader, accepted, readCurrent }
}

it('按作者选择顺序读取两页核对后的正式稿，重复或异常章号在访问正文前拒绝', async () => {
  const { reader } = source()
  for (const sequence of [[], [1, 1], [0], [1.1], Array.from({ length: 51 }, (_, i) => i + 1)]) {
    await expect(finalized(reader, sequence)).rejects.toThrow('range')
  }
  expect(reader.readCurrent).not.toHaveBeenCalled()
  const items = await finalized(reader, [2, 1])
  expect(reader.reconcile).toHaveBeenLastCalledWith(200, 200)
  expect(items.map(i => i.title)).toEqual(['标题2', '标题1'])
})

it('拒绝已撤回、已改动和不存在的正式稿', async () => {
  const { reader, accepted, readCurrent } = source()
  vi.mocked(reader.listChanges).mockResolvedValueOnce([accepted, { ...accepted, kind: 'withdrawn', sourceEventSeq: 3 }] as Awaited<ReturnType<typeof reader.listChanges>>)
  await expect(finalized(reader, [1])).rejects.toThrow('changed')
  await expect(finalized(reader, [9])).rejects.toThrow('changed')
  expect(readCurrent).not.toHaveBeenCalled()
  readCurrent.mockResolvedValueOnce('')
  await expect(finalized(reader, [1])).rejects.toThrow('changed')
})
