import { expect, it, vi } from 'vitest'
import { atSite, publicAddress, retryTime, SiteFailure } from './publication-network'
import { resolveSite } from './publication-feed'

it('仅接收无凭据的 HTTPS 公开来源，连接不使用私网和保留地址', () => {
  for (const value of ['http://example.org', 'https://a:b@example.org', 'https://example.org:8080', 'https://example.org/?token=test']) {
    expect(() => resolveSite(value)).toThrow()
  }
  for (const ip of ['::1', '127.1.2.3', '169.254.169.254', '100.64.0.1', '10.1.1.1', '172.31.0.1', '192.168.2.1', '198.18.0.1', '224.0.0.1']) {
    expect(publicAddress(ip)).toBe(false)
  }
  expect(publicAddress('8.8.8.8')).toBe(true)
  expect(resolveSite('https://ncode.syosetu.com/N0001A/3/').endpoint.searchParams.get('ncode')).toBe('n0001a')
})

it('并发、休眠后补查和 Retry-After 秒数及绝对时间共享同一个站点限制', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(1000)
    expect(retryTime('Thu, 01 Jan 1970 00:01:00 GMT', 1000)).toBe(60000)
    const read = vi.fn(async () => 1)
    const first = atSite('test', async () => { throw new SiteFailure('limited', retryTime('60', Date.now())) })
    await expect(atSite('test', read)).rejects.toThrow('limited')
    await expect(first).rejects.toThrow('limited')
    vi.setSystemTime(60000)
    await expect(atSite('test', read)).rejects.toThrow('limited')
    expect(read).not.toHaveBeenCalled()
    vi.setSystemTime(3600000)
    await expect(atSite('test', read)).resolves.toBe(1)
  } finally { vi.useRealTimers() }
})
