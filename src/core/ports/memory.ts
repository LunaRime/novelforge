import type { StorySourceRevision, StorySourceSnapshot } from '../domain/source-identity'

export interface MemorySourceScope extends StorySourceSnapshot {
  connectionToken: string
}

export interface CommittedStorySourceChange extends StorySourceRevision {
  eventId: string
  kind: 'accepted' | 'withdrawn'
}

export type MemorySourceEnqueueResult =
  | { status: 'queued' | 'already-queued'; jobId: string }
  | { status: 'conflict' }

export interface MemorySourceJobPort {
  /**
   * 持久化任务时再次核对连接及已提交事件。相同作用域和 eventId 重试返回原 jobId，
   * 同一个 eventId 的来源内容不一致时返回冲突。
   */
  enqueue(scope: MemorySourceScope, change: CommittedStorySourceChange): Promise<MemorySourceEnqueueResult>
}
