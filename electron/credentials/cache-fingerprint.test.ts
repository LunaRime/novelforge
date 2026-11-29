import { randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createCredentialCacheFingerprint } from './cache-fingerprint'

it('并发派生复用同一个异步任务，指纹仅在同一盐和凭据内一致', async () => {
  const salt = randomBytes(32)
  const derive = createCredentialCacheFingerprint(salt)
  const pending = derive('fixture-key')
  expect(pending).toBeInstanceOf(Promise)
  expect(derive('fixture-key')).toBe(pending)
  const fingerprint = await pending
  expect(await createCredentialCacheFingerprint(salt)('fixture-key')).toBe(fingerprint)
  expect(await derive('different-key')).not.toBe(fingerprint)
  expect(await createCredentialCacheFingerprint()('fixture-key')).not.toBe(fingerprint)
})

it('短期缓存到期后重新派生同一稳定指纹', async () => {
  vi.useFakeTimers()
  try {
    const derive = createCredentialCacheFingerprint()
    const pending = derive('fixture-key')
    const fingerprint = await pending
    vi.advanceTimersByTime(5 * 60 * 1000)
    const refreshed = derive('fixture-key')
    expect(refreshed).not.toBe(pending)
    expect(await refreshed).toBe(fingerprint)
  } finally { vi.useRealTimers() }
})
