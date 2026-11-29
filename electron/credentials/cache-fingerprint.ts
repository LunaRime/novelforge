import { createSecretKey, randomBytes, scrypt, type KeyObject } from 'node:crypto'

const MAX_CACHED_FINGERPRINTS = 128
const CACHE_TTL_MS = 5 * 60 * 1000
type CachedFingerprint = { key: KeyObject; fingerprint: Promise<string>; timer: NodeJS.Timeout }

/** 同一缓存域中复用派生结果，避免每次生成或列举同账户模型时重复执行密钥派生。 */
export function createCredentialCacheFingerprint(salt: Uint8Array = randomBytes(32)) {
  const fingerprints: CachedFingerprint[] = []
  const discard = (entry: CachedFingerprint) => {
    clearTimeout(entry.timer)
    const index = fingerprints.indexOf(entry)
    if (index >= 0) fingerprints.splice(index, 1)
  }

  return (credential: string): Promise<string> => {
    // 短期缓存用原生密钥句柄比较，避免明文字符串驻留在 JS 索引中，也不生成额外的快速散列。
    const bytes = Buffer.from(credential)
    const key = createSecretKey(bytes)
    bytes.fill(0)
    const cached = fingerprints.find(entry => entry.key.equals(key))
    if (cached) return cached.fingerprint

    // 用线程池派生稳定指纹，主进程可继续服务其他窗口。
    const fingerprint = new Promise<string>((resolve, reject) => {
      scrypt(credential, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, result) => {
        if (error) reject(error)
        else resolve(result.toString('hex'))
      })
    })
    if (fingerprints.length >= MAX_CACHED_FINGERPRINTS) discard(fingerprints[0])
    const timer = setTimeout(() => discard(entry), CACHE_TTL_MS).unref()
    const entry: CachedFingerprint = { key, fingerprint, timer }
    fingerprints.push(entry)
    void fingerprint.catch(() => discard(entry))
    return fingerprint
  }
}
