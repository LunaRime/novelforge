import { hasIdentity, hasSourceRevision, isSourceWithinSnapshot } from '../domain/source-identity'
import type { CommittedStorySourceChange, MemorySourceJobPort, MemorySourceScope } from '../ports/memory'

/** 只把具有已提交来源身份的变更交给记忆队列。入队回执表示任务已登记。 */
export async function enqueueMemorySourceChange(
  scope: MemorySourceScope,
  change: CommittedStorySourceChange,
  port: MemorySourceJobPort,
) {
  if (!hasIdentity(scope.connectionToken) || !hasIdentity(change.eventId)
      || !hasSourceRevision(change) || !isSourceWithinSnapshot(scope, change)
      || (change.kind !== 'accepted' && change.kind !== 'withdrawn')) return { status: 'invalid-source' } as const
  // 入队端口可能等到事务槽位才写入，来源和连接信息均使用提交时的副本。
  return port.enqueue({ ...scope }, { ...change })
}
