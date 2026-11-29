import { createHmac, randomBytes, scrypt } from 'node:crypto'

const MAX_CACHED_FINGERPRINTS = 128

/** 同一缓存域中复用派生结果，避免每次生成或列举同账户模型时重复执行密钥派生。 */
export function createCredentialCacheFingerprint(salt: Uint8Array = randomBytes(32)) {
  const lookupSecret = randomBytes(32)
  const fingerprints = new Map<string, Promise<string>>()
  return (credential: string): Promise<string> => {
    // 进程随机密钥保护内存索引。HMAC 及其密钥均不落盘，缓存不持有原始凭据。
    const lookup = createHmac('sha256', lookupSecret).update(credential).digest('hex')
    const cached = fingerprints.get(lookup)
    if (cached) return cached

    // 用线程池派生稳定指纹，主进程可继续服务其他窗口。
    const fingerprint = new Promise<string>((resolve, reject) => {
      scrypt(credential, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, result) => {
        if (error) reject(error)
        else resolve(result.toString('hex'))
      })
    })
    if (fingerprints.size >= MAX_CACHED_FINGERPRINTS) {
      const oldest = fingerprints.keys().next().value
      if (oldest !== undefined) fingerprints.delete(oldest)
    }
    fingerprints.set(lookup, fingerprint)
    void fingerprint.catch(() => { if (fingerprints.get(lookup) === fingerprint) fingerprints.delete(lookup) })
    return fingerprint
  }
}
