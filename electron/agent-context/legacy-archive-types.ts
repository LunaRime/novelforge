import { createHash } from 'node:crypto'
import type { ConversationBlobRef, ConversationEventInput } from '../../src/core'

export const LEGACY_CHAT_BRANCH_ID = 'main'

export interface LegacyArchiveBackup {
  archive: ConversationBlobRef
  originals: ConversationBlobRef | null
}

export interface LegacyCompressedBatch {
  batch: number
  /** 旧批次的兼容标识，后续恢复入口可按会话定位。 */
  checkpointId: string
  summary: string
  source: 'inline' | 'external' | null
  original: ConversationBlobRef | null
  messageCount: number
  reason?: 'missing-original' | 'invalid-original' | 'conflicting-original' | 'count-mismatch'
}

export interface LegacyArchiveManifest {
  version: 1
  conversationId: string
  projectId: string | null
  backup: LegacyArchiveBackup
  originalsStatus: 'missing' | 'valid' | 'invalid'
  messageCount: number
  /** 对有序消息载荷计算的 SHA-256，写入账本前复核。 */
  messagesSha256: string
  batches: LegacyCompressedBatch[]
  rewound: Array<{ id: string; messageId: string; record: ConversationBlobRef; messageCount: number }>
  subSessions: Array<{ id: string; record: ConversationBlobRef; messageCount: number }>
  unreferencedOriginalBatches: number[]
}

/** 已备份并复核来源文件的导入材料，尚未写入会话账本。 */
export interface PreparedLegacyArchive {
  manifest: LegacyArchiveManifest
  events: readonly ConversationEventInput[]
}

export function hashLegacyMessagePayloads(payloads: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(payloads)).digest('hex')
}
