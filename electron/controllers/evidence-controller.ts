import { isEventSequence, type EmbeddingSpaceId } from '../../src/core'
import type { EvidenceIndexStatus, EvidenceRebuildStatus, EvidenceRequest } from '../../src/shared/evidence-retrieval'
import { capturePilotProject } from '../agent-context/pilot-project'
import { retrievalTrackingExists } from '../retrieval/project'
import { evidenceGeneration, rebuildStoryEvidence, retrieveStoryEvidence } from '../retrieval/story-retrieval'
import { resolveRetrievalEmbedding } from '../retrieval/vector-provider'
import { guardedHandle } from '../security/ipc-guard'
import { captureFileMemorySource } from '../services/memory-source-file'
import { captureSqliteMemorySource } from '../services/memory-source-sqlite'

const running = new Map<string, { controller: AbortController; senderId: number; connectionToken: string }>()

/** 从主进程当前作品或已授权文件会话获取来源。请求不能指定磁盘路径。 */
function captureSource(senderId: number, token: string | undefined, create = false) {
  if (token === undefined) {
    const { root } = capturePilotProject()
    return root && (create || retrievalTrackingExists(root)) ? captureSqliteMemorySource(create) : null
  }
  if (typeof token !== 'string' || !token.length || token.length > 160) return null
  const source = captureFileMemorySource(senderId, token, true)
  return source && (create || retrievalTrackingExists(source.projectPath)) ? source : null
}

function idList(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length <= 24
    && value.every(id => typeof id === 'string' && id.length >= 1 && id.length <= 160))
}

function validRequest(value: EvidenceRequest): boolean {
  return value != null && typeof value.query === 'string' && value.query.length <= 4_000 && !!value.query.trim()
    && ['continue', 'revise', 'audit', 'lookup', 'plan'].includes(value.purpose) && isEventSequence(value.acceptedThroughSeq)
    && (value.mode === undefined || ['local', 'global', 'both'].includes(value.mode))
    && (value.povId === undefined || (typeof value.povId === 'string' && value.povId.length <= 160))
    && idList(value.entityIds) && idList(value.requiredSourceIds) && idList(value.requiredLiterals)
}

export function registerEvidenceController(): void {
  guardedHandle('retrieval-v2:status', async ({ sender }, token?: string): Promise<EvidenceIndexStatus> => {
    try {
      const source = captureSource(sender.id, token)
      if (!source) return { running: false }
      const scope = source.scope()
      const index = await evidenceGeneration(source)
      source.scope()
      return { running: running.has(scope.projectId), generationId: index?.generationId, sourceWatermark: index?.sourceWatermark,
        latestWatermark: scope.sourceWatermark, sourceCount: index?.sourceCount, chunkCount: index?.chunkCount,
        semantic: !!index?.spaceIds.length }
    } catch { return { running: false } }
  })
  guardedHandle('retrieval-v2:rebuild', async ({ sender }, mode: 'lexical' | 'semantic', token?: string): Promise<EvidenceRebuildStatus> => {
    if (!['lexical', 'semantic'].includes(mode)) return 'unavailable'
    try {
      const source = captureSource(sender.id, token, true)
      if (!source) return 'unavailable'
      const { projectId, connectionToken } = source.scope()
      if (running.has(projectId)) return 'busy'
      const embedding = mode === 'semantic' ? resolveRetrievalEmbedding() : null
      if (mode === 'semantic' && !embedding) return 'model-unavailable'
      const controller = new AbortController()
      running.set(projectId, { controller, senderId: sender.id, connectionToken })
      const unsubscribe = () => controller.abort()
      sender.once('destroyed', unsubscribe)
      try {
        await rebuildStoryEvidence(source, embedding, controller.signal)
        return 'ready'
      } catch { return controller.signal.aborted ? 'cancelled' : 'unavailable' }
      finally { running.delete(projectId); sender.removeListener('destroyed', unsubscribe) }
    } catch { return 'unavailable' }
  })
  guardedHandle('retrieval-v2:cancel', ({ sender }, token?: string): boolean => {
    try {
      const scope = captureSource(sender.id, token)?.scope()
      if (!scope) return false
      const job = running.get(scope.projectId)
      if (!job || job.senderId !== sender.id || job.connectionToken !== scope.connectionToken) return false
      job.controller.abort()
      return true
    } catch { return false }
  })
  guardedHandle('retrieval-v2:query', async ({ sender }, request: EvidenceRequest, token?: string) => {
    if (!validRequest(request)) return null
    try {
      const source = captureSource(sender.id, token)
      if (!source) return null
      return await retrieveStoryEvidence(source, request, spaces => {
        for (const spaceId of spaces) {
          const embedding = resolveRetrievalEmbedding(spaceId as EmbeddingSpaceId)
          if (embedding) return embedding
        }
        return null
      })
    } catch { return null }
  })
}
