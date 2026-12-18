import { beforeEach, expect, it, vi } from 'vitest'
import { EmbeddingService } from './embedding-service'

const api = vi.hoisted(() => vi.fn<(texts: string[]) => Promise<number[][]>>())
vi.mock('electron', () => ({}))
vi.mock('./utils/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }))
vi.mock('./credentials/resolve', () => ({}))
vi.mock('./llm/llm-factory', () => ({}))
vi.mock('./embedding', () => ({ generateEmbeddings: api }))

const config = { modelId: 'a', modelName: 'a', protocol: 'openai' as const, baseUrl: 'local', apiKey: '', dimensions: 2 }
let service: EmbeddingService
beforeEach(() => {
  api.mockReset().mockImplementation(async texts => texts.map(text => [text.length, 1]))
  service = new EmbeddingService()
  service.configure(config)
})

it('同文本在途计算共享，向量不共用可写数组，显式跳过缓存仍发起请求', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, () => service.embed('同文')))
  expect(api).toHaveBeenCalledOnce()
  expect(results.filter(r => r.tokens > 0)).toHaveLength(1)
  results[0].vector[0] = 0
  expect(results[1].vector).toEqual([2, 1])
  expect((await service.embed('同文')).vector).toEqual([2, 1])
  expect(service.getCacheStats()).toMatchObject({ shared: 19, size: 1, hits: 1, vectorBytes: 16 })
  await service.embed('同文', { skipCache: true })
  expect(api).toHaveBeenCalledTimes(2)
})

it('切换同维模型后，迟到结果只交给原调用方', async () => {
  let finish!: (vectors: number[][]) => void
  api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const old = service.embed('同文')
  service.configure({ ...config, modelId: 'b' })
  const current = await service.embed('同文')
  finish([[99, 0]])
  expect((await old).vector).toEqual([99, 0])
  expect((await service.embed('同文')).vector).toEqual(current.vector)
  expect(api).toHaveBeenCalledTimes(2)
})

it('共享失败不会阻止重试，批量热读顺序与冷读一致', async () => {
  api.mockRejectedValueOnce(new Error('offline'))
  const failed = await Promise.allSettled([service.embed('甲'), service.embed('甲')])
  expect(failed.every(r => r.status === 'rejected')).toBe(true)
  await service.embed('甲')
  const cold = await service.embedBatch(['甲', '乙丙', '甲'])
  const hot = await service.embedBatch(['甲', '乙丙', '甲'])
  expect(hot.map(v => v.vector)).toEqual(cold.map(v => v.vector))
  expect(hot.map(v => v.vector)).toEqual([[1, 1], [2, 1], [1, 1]])
  service.clearCache()
  expect(service.getCacheStats()).toMatchObject({ size: 0, vectorBytes: 0, shared: 0 })
})

it('条目达到上限后淘汰最久未用项，保留向量维度和载荷统计', async () => {
  const texts = Array.from({ length: 10_001 }, (_, i) => String(i))
  await service.embedBatch(texts)
  expect(service.getCacheStats()).toMatchObject({ size: 10_000, dimensions: 2, vectorBytes: 160_000, evictions: 1 })
  api.mockClear()
  await service.embed('10000')
  expect(api).not.toHaveBeenCalled()
  await service.embed('0')
  expect(api).toHaveBeenCalledOnce()
})
