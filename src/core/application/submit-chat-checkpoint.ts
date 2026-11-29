import { hasIdentity, isEventSequence } from '../domain/source-identity'
import type { ChatBranchSnapshot, CompressionExperimentBranch, ConversationCheckpointPort, PreparedChatCheckpoint } from '../ports/conversation'

export function isChatBranchSnapshot(source: Readonly<ChatBranchSnapshot>): boolean {
  return source?.kind === 'chat' && hasIdentity(source.conversationId) && hasIdentity(source.branchId)
    && (source.projectId === null || hasIdentity(source.projectId))
    && isEventSequence(source.revision) && isEventSequence(source.eventWatermark)
}

/** 试验冻结某个聊天版本并使用独立分支 ID，供后续隔离评估。 */
export function createCompressionExperimentBranch(
  branchId: string,
  source: Readonly<ChatBranchSnapshot>,
): CompressionExperimentBranch | null {
  if (!hasIdentity(branchId) || !isChatBranchSnapshot(source) || branchId === source.branchId) return null
  return { kind: 'compression-experiment', conversationId: source.conversationId, branchId, base: { ...source } }
}

export function isPreparedChatCheckpoint(checkpoint: PreparedChatCheckpoint): boolean {
  if (!checkpoint) return false
  const { source, checkpointId, sourceManifestHash, firstEventSeq, lastEventSeq } = checkpoint
  return isChatBranchSnapshot(source) && hasIdentity(checkpointId) && hasIdentity(sourceManifestHash)
    && isEventSequence(firstEventSeq) && firstEventSeq > 0 && isEventSequence(lastEventSeq)
    && firstEventSeq <= lastEventSeq && lastEventSeq <= source.eventWatermark
}

/** 只有聊天来源可提交活动检查点，持久化比较与安装由端口原子完成。 */
export async function submitChatCheckpoint(checkpoint: PreparedChatCheckpoint, port: ConversationCheckpointPort) {
  if (!isPreparedChatCheckpoint(checkpoint)) return { status: 'invalid-source' } as const
  // 等待事务期间沿用生成时的 revision 和水位。
  return port.commitCheckpoint({ ...checkpoint, source: { ...checkpoint.source } })
}
