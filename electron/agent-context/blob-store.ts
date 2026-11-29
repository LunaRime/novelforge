import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isEventSequence, type ConversationBlobRef } from '../../src/core'

const SHA256 = /^[a-f0-9]{64}$/

export function isConversationBlobRef(ref: ConversationBlobRef | null | undefined): ref is ConversationBlobRef {
  return !!ref && typeof ref.sha256 === 'string' && SHA256.test(ref.sha256) && isEventSequence(ref.bytes)
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export class ConversationBlobStore {
  constructor(private readonly directory: string) {}

  /** 分卷在同目录发布，校验通过后才能被会话事务引用。 */
  store(bytes: Uint8Array, options: { repairCorruptCopy?: boolean } = {}): ConversationBlobRef {
    const ref = { sha256: sha256(bytes), bytes: bytes.byteLength }
    const target = join(this.directory, `${ref.sha256}.bin`)
    if (existsSync(target)) {
      if (this.read(ref)) return ref
      if (!options.repairCorruptCopy) throw new Error('Conversation blob failed integrity verification')
      // 只有调用方持有完整原文时才修复冗余副本。先保留损坏样本，再原子发布同哈希字节。
      copyFileSync(target, join(this.directory, `.corrupt-${ref.sha256}-${randomUUID()}.bin`))
    }
    mkdirSync(this.directory, { recursive: true })
    const temporary = join(this.directory, `.${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, bytes, { flag: 'wx', flush: true })
      try {
        renameSync(temporary, target)
      } catch (error) {
        // 另一连接可能已发布同一内容，仅在目标分卷校验通过时接受这次重试。
        if (!this.read(ref)) throw error
      }
    } finally {
      rmSync(temporary, { force: true })
    }
    return ref
  }

  read(ref: ConversationBlobRef): Buffer | null {
    if (!isConversationBlobRef(ref)) return null
    try {
      const data = readFileSync(join(this.directory, `${ref.sha256}.bin`))
      return data.byteLength === ref.bytes && sha256(data) === ref.sha256 ? data : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
}
