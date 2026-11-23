/** 兼容旧的前缀记账与压缩锚点指纹。账本分卷依然使用 SHA-256 校验。 */
export function computePrefixFingerprint(text: string): string {
  if (!text) return ''
  const fingerprint = (seed: number) => {
    let hash = seed
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0
    return hash.toString(16).padStart(8, '0')
  }
  return `${fingerprint(0x811c9dc5)}${fingerprint(0x01234567)}`.slice(0, 12)
}
