import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { cloudModel, cloudSpend, reserveCloud } from '../../src/shared/artwork-cloud'
import type { ArtJob } from '../../src/shared/artwork'
import { fetchCloud, pollEndpoint, sampleEndpoint, submitCloud } from './artwork-bfl'

const { send, lookup } = vi.hoisted(() => ({ send: vi.fn(), lookup: vi.fn() }))
vi.mock('node:https', () => ({ request: send }))
vi.mock('node:dns/promises', () => ({ resolve4: lookup }))
afterEach(() => vi.resetAllMocks())

const poll = 'https://api.us1.bfl.ai/v1/get_result?id=remote'
const sample = 'https://delivery-us1.bfl.ai/image.png?sig=temporary'
const job: ArtJob = { id: 'job', state: 'queued', template: 'bfl-v1', model: cloudModel, seed: 7, width: 512, height: 768,
  prompt: '画面', created: 1, cloud: reserveCloud([], { limit: 4 }) }
it('下载中途断网时丢弃残片，重新查询任务只发送 GET', async () => {
  lookup.mockResolvedValue(['8.8.8.8'])
  const remote = { ...job, remote: 'remote', cloud: { ...job.cloud!, poll } }
  reply({ id: 'remote', status: 'Ready', result: { sample } })
  send.mockImplementationOnce((_options, callback) => Object.assign(new EventEmitter(), {
    end() {
      const stream = Object.assign(new EventEmitter(), { statusCode: 200 })
      callback(stream)
      stream.emit('data', Buffer.from('partial'))
      stream.emit('error', new Error('connection reset'))
    },
  }))
  await expect(fetchCloud(remote, 'fixture', vi.fn())).rejects.toThrow('cloud')
  reply({ id: 'remote', status: 'Ready', result: { sample } })
  reply('complete')
  expect(await fetchCloud(remote, 'fixture', vi.fn())).toEqual(Buffer.from('"complete"'))
  expect(send.mock.calls.map(([opts]) => opts.method)).toEqual(['GET', 'GET', 'GET', 'GET'])
})

function reply(data: unknown, status = 200) {
  send.mockImplementationOnce((_options, callback) => Object.assign(new EventEmitter(), {
    end: vi.fn(() => callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), { statusCode: status }))),
  }))
}

it('项目累计上限包含未知结果并按返回费用核算，拒绝非本项目参考图', () => {
  expect(() => reserveCloud([{ ...job, state: 'check' }], { limit: 7 })).toThrow('budget')
  expect(() => reserveCloud([], { limit: 8, reference: 'a'.repeat(64) })).toThrow('invalid')
  expect(cloudSpend([{ ...job, adopted: true, cloud: { ...job.cloud!, cost: 5 } }, job])).toMatchObject({ used: 9, average: 9 })
})

it('拒绝轮询地址换域、重复编号和内网解析', async () => {
  for (const url of [poll + '&id=remote', poll.replace('bfl.ai', 'bfl.ai.example.org'), poll.replace('https', 'http'), poll.replace('remote', 'wrong')]) {
    expect(() => pollEndpoint(url, 'remote')).toThrow('cloud')
  }
  expect(() => sampleEndpoint('https://127.0.0.1/a')).toThrow('cloud')
  lookup.mockResolvedValue(['127.0.0.1'])
  await expect(submitCloud(job, 'fixture')).rejects.toThrow('cloud')
  expect(send).not.toHaveBeenCalled()
})

it('过期下载重新查询原任务，只有一次计费提交，下载不带密钥', async () => {
  lookup.mockResolvedValue(['8.8.8.8'])
  reply({ polling_url: poll, id: 'remote', cost: 4 })
  const remote = { ...job, ...await submitCloud(job, 'fixture') }
  for (const status of [403, 200]) {
    reply({ id: 'remote', status: 'Ready', result: { sample } })
    reply('png', status)
  }
  await expect(fetchCloud(remote, 'fixture', vi.fn())).rejects.toThrow('expired')
  expect(await fetchCloud(remote, 'fixture', vi.fn())).toBeDefined()
  expect(send.mock.calls.map(([opts]) => opts.method)).toEqual(['POST', 'GET', 'GET', 'GET', 'GET'])
  expect(send.mock.calls[2][0].headers['x-key']).toBeUndefined()
  expect(JSON.stringify(remote)).not.toContain('fixture')
})
