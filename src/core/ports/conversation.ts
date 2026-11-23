export interface ChatBranchKey {
  conversationId: string
  branchId: string
}

export interface NewChatBranch extends ChatBranchKey {
  /** 未绑定到作品的会话为 null。 */
  projectId: string | null
}

export interface ChatBranchSnapshot extends NewChatBranch {
  kind: 'chat'
  /** 会话写入比较使用的持久版本，与事件序号分别递进。 */
  revision: number
  /** 该聊天分支可见的最后一条事件序号。 */
  eventWatermark: number
}

export interface ConversationBlobRef {
  sha256: string
  /** 原始编码后的字节数。 */
  bytes: number
}

export interface ConversationEventInput {
  eventId: string
  kind: 'message' | 'message-edited' | 'message-deleted' | 'tool-receipt' | 'archive-view'
  role: 'system' | 'user' | 'assistant' | 'tool' | null
  createdAtMs: number
  payload: { kind: 'inline'; text: string } | { kind: 'blob'; ref: ConversationBlobRef }
}

export interface ConversationEvent extends ConversationEventInput {
  seq: number
}

export type ConversationAppendResult =
  | { status: 'appended' | 'already-appended'; snapshot: ChatBranchSnapshot }
  | { status: 'conflict' | 'invalid-event' | 'unavailable-blob' }

export interface CompressionExperimentBranch {
  kind: 'compression-experiment'
  conversationId: string
  branchId: string
  base: Readonly<ChatBranchSnapshot>
}

export interface PreparedChatCheckpoint {
  checkpointId: string
  source: Readonly<ChatBranchSnapshot>
  sourceManifestHash: string
  firstEventSeq: number
  lastEventSeq: number
}

export type ConversationCheckpointResult =
  | { status: 'committed' | 'already-committed'; checkpointId: string }
  | { status: 'conflict' }

export interface ConversationCheckpointPort {
  /**
   * 在同一事务核对来源分支、revision、水位与原文清单，再更新活动检查点。
   * 已完成的同请求重试返回原回执，旧版本或复用 ID 的异请求返回冲突。
   */
  commitCheckpoint(checkpoint: PreparedChatCheckpoint): Promise<ConversationCheckpointResult>
}
