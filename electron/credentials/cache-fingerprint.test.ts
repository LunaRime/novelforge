import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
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
