import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { generateCapacityChapters } from '../tests/fixtures/ai-longform/corpus'
import { addChunks, closeConnection, getStats, searchWithScope } from './vector-store'

vi.mock('./utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: console.warn, error: console.error },
}))

// 仅在本地显式启用。用固定向量排除模型和网络波动，验证真实索引读写与范围过滤。
it.runIf(process.env.NOVELFORGE_DESKTOP_MIXED === '1')('五百万字分批索引期间仍可检索已提交的证据', async () => {
  const chapters = [...generateCapacityChapters('5m')]
  const timings: number[] = []
  for (let round = 0; round < 5; round++) {
    const project = mkdtempSync(path.join(tmpdir(), 'nf-mixed-'))
    const start = performance.now()
    let peak = 0
    try {
      const anchor = ['石阶密函', '港口回执', '旧门线索']
      const vectors = [[1, 0], [0.8, 0.6], [0, 1]]
      const seed = await addChunks(project, 'anchor', 'anchor.txt', anchor, vectors, undefined, { chapterNumber: 1 })
      expect(seed.success).toBe(true)
      const query = async () => {
        const before = performance.now()
        const hits = await searchWithScope(project, '石阶密函', [1, 0], 3, [1, 1])
        timings.push(performance.now() - before)
        expect(hits.map(hit => hit.text)).toEqual(anchor)
        expect(hits.every(hit => hit.fileName === 'anchor.txt')).toBe(true)
      }
      // 每批对应一个独立资料文件，前台查询只允许使用第一份已提交资料。
      for (let offset = 0; offset < chapters.length; offset += 100) {
        const texts = chapters.slice(offset, offset + 100).map(c => c.text)
        const [added, read] = await Promise.allSettled([
          addChunks(project, 'batch-' + offset, offset + '.txt', texts, texts.map(() => [1, 0]), undefined, { chapterNumber: offset + 2 }),
          query(),
        ])
        if (added.status === 'rejected') throw added.reason
        if (read.status === 'rejected') throw read.reason
        expect(added.value).toMatchObject({ success: true, chunkCount: texts.length })
        peak = Math.max(peak, process.memoryUsage().rss)
      }
      const elapsed = performance.now() - start
      await closeConnection(project)
      expect((await getStats(project)).totalChunks).toBe(chapters.length + anchor.length)
      await query()
      console.info({ round, elapsed, peak })
    } finally {
      await closeConnection(project)
      rmSync(project, { recursive: true, force: true })
    }
  }
  timings.sort((a, b) => a - b)
  console.info({ samples: timings.length, p95: timings[Math.ceil(timings.length * 0.95) - 1], max: timings.at(-1) })
}, 600_000)
