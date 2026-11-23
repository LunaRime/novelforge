import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasIdentity, isChatBranchSnapshot, type ChatBranchSnapshot } from '../../src/core'
import type { ConversationPilotWrite } from '../../src/shared/conversation-pilot'

/** SQLite 暂不可写时，暂存已接收的写意图。读取投影仍以账本为准。 */
export class PendingPilotWrites {
  constructor(private readonly directory: string) {}

  private file(source: ChatBranchSnapshot): string {
    const key = JSON.stringify([source.projectId, source.conversationId, source.branchId])
    return join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`)
  }

  read(source: ChatBranchSnapshot): ConversationPilotWrite | undefined {
    try {
      const path = this.file(source)
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
      const request = JSON.parse(readFileSync(path, 'utf8')) as ConversationPilotWrite | null
      if (request && isChatBranchSnapshot(request.source) && hasIdentity(request.operationId) && !request.checkpoint
        && request.source.conversationId === source.conversationId && request.source.projectId === source.projectId
        && request.source.branchId === source.branchId && (request.archive === null || typeof request.archive === 'string')
        && (request.originals == null || typeof request.originals === 'string')) return request
    } catch { /* 日志损坏时仍允许从账本读取已确认状态。 */ }
  }

  keep(request: ConversationPilotWrite): void {
    // 摘要候选依赖当时的模型和作品会话，退出后重新生成；普通写入可继续对账。
    if (request.checkpoint || !hasIdentity(request.operationId) || this.read(request.source)) return
    mkdirSync(this.directory, { recursive: true })
    const path = this.file(request.source)
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(request), { flag: 'wx', flush: true })
      renameSync(temporary, path)
    } finally {
      rmSync(temporary, { force: true })
    }
  }

  clear(request: ConversationPilotWrite): void {
    if (this.read(request.source)?.operationId === request.operationId) rmSync(this.file(request.source), { force: true })
  }
}
