import { afterEach, expect, it, vi } from 'vitest'
import { fetchImage, models, submit } from './artwork-comfy'
import type { ArtJob } from '../../src/shared/artwork'

afterEach(() => vi.unstubAllGlobals())
const job: ArtJob = { id: 'job', state: 'submitted', remote: 'abc', template: 'sd-v1', seed: 1,
  width: 512, height: 768, model: 'model', prompt: '雨', created: 1 }

it('缺少必要节点时拒绝排队，固定模板只请求一张图', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ prompt_id: 'abc' }))
  vi.stubGlobal('fetch', request)
  await expect(models()).rejects.toThrow('model')
  expect(await submit(job)).toBe('abc')
  const body = JSON.parse(request.mock.calls[1][1].body)
  expect(body.prompt[4].inputs.batch_size).toBe(1)
  expect(body.prompt[2].inputs.text).toBe('雨')
  expect(request.mock.calls[1][1].redirect).toBe('error')
})

it('历史查回只读取同一操作的输出，断线不创建新任务', async () => {
  const history = (filename: string) => Response.json({ abc: { outputs: { 7: { images: [{ type: 'output', subfolder: '', filename }] } } } })
  const request = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(history('nf_other_1.png')).mockResolvedValueOnce(history('nf_job_1.png')).mockResolvedValueOnce(new Response('ok'))
  vi.stubGlobal('fetch', request)
  const fetching = vi.fn()
  await expect(fetchImage(job, fetching)).rejects.toThrow('offline')
  expect(await fetchImage(job, fetching)).toBeUndefined()
  await expect(fetchImage(job, fetching)).rejects.toThrow('failed')
  expect((await fetchImage(job, fetching))?.toString()).toBe('ok')
  expect(fetching).toHaveBeenCalledTimes(1)
  expect(request.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true)
})
