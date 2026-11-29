import { randomBytes, scryptSync } from 'node:crypto'

const MAX_CACHED_FINGERPRINTS = 128

/** 同一缓存域中复用派生结果，避免每次生成或列举同账户模型时重复执行密钥派生。 */
export function createCredentialCacheFingerprint(salt = randomBytes(32)) {
  const fingerprints = new Map<string, string>()
  return (credential: string): string => {
    const cached = fingerprints.get(credential)
    if (cached) return cached

    // 凭据可能是短口令。使用带盐的内存困难派生，避免磁盘指纹成为低成本的离线校验值。
    const fingerprint = scryptSync(credential, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString('hex')
    if (fingerprints.size >= MAX_CACHED_FINGERPRINTS) {
      const oldest = fingerprints.keys().next().value
      if (oldest !== undefined) fingerprints.delete(oldest)
    }
    fingerprints.set(credential, fingerprint)
    return fingerprint
  }
}
