import { RuntimeScopeChanged } from '../../core'
import type { AgentConversation } from '../../shared/agent-conversation'
import { t } from '../../shared/locale'
import { captureCompactionSource } from './archive-codec'
import { parseCompactArgs, type CompactRequest } from './compact-command'
import { writeBatchOriginal } from './compaction-originals'
import {
  prepareManualCompaction, prepareManualRestore, type CompactionViewPatch, type ManualCandidate, type ManualCompactionView,
} from './manual-compaction'
import { captureAgentProject, getAgentRuntimePorts } from './runtime-ports'

interface Bindings {
  get: () => {
    generating: boolean
    manualCompaction: ManualCompactionView | null
    getActiveConversation(): AgentConversation | null
  }
  setView: (view: ManualCompactionView | null) => void
  modelFor: (conversation: AgentConversation) => string | undefined
  characterNames: () => string[]
  usesLedger: (conversationId: string) => boolean
  save: (source: AgentConversation, patch: CompactionViewPatch, isCurrent: () => boolean, candidate?: ManualCandidate) => Promise<boolean>
  report: (kind: 'success' | 'error' | 'info', message: string) => void
}

type Source = { conversation: AgentConversation; isCurrent: () => boolean }
type Job = {
  key: { id: string; conversationId: string }
  request: CompactRequest
  isProjectCurrent: () => boolean
  preview?: { source: Source; candidate: ManualCandidate }
}

/** 只持有一个当前命令，候选来源和取消状态不进入归档。 */
export function createManualCompactionSession({ get, setView, modelFor, characterNames, usesLedger, save, report }: Bindings) {
  let job: Job | undefined
  const ownsView = (entry: Job) => job === entry && get().manualCompaction?.id === entry.key.id
  const isActive = (entry: Job) => ownsView(entry) && entry.isProjectCurrent()
    && get().getActiveConversation()?.id === entry.key.conversationId

  function fail(entry: Job, error: unknown) {
    if (!ownsView(entry)) return
    // 模型切换也会抛出来源失效错误，用户看到的是与会话、项目切换一致的提示。
    const message = isActive(entry) && error instanceof Error && !(error instanceof RuntimeScopeChanged)
      ? error.message : t('ccr.regenerateSourceChanged')
    setView({ ...entry.key, stage: 'error', message })
    report('error', message)
    job = undefined
  }

  async function savePrepared(entry: Job, source: Source, patch: CompactionViewPatch, candidate?: ManualCandidate) {
    if (!source.isCurrent()) throw new Error(t('ccr.regenerateSourceChanged'))
    setView({ ...entry.key, stage: 'saving' })
    // 旧归档单独保存分卷。账本在同一事务提交原文、摘要和经验候选。
    if (candidate && !usesLedger(source.conversation.id)
      && !await writeBatchOriginal(source.conversation.id, candidate.checkpoint.batch, candidate.originals)) {
      throw new Error(t('ccr.originalWriteFailed'))
    }
    if (!source.isCurrent()) throw new Error(t('ccr.regenerateSourceChanged'))
    if (!await save(source.conversation, patch, source.isCurrent, candidate)) {
      throw new Error(source.isCurrent() ? t('ccr.commandArchiveFailed') : t('ccr.regenerateSourceChanged'))
    }
    const message = t(candidate ? 'ccr.commandCommitted' : 'ccr.commandRestored')
    if (ownsView(entry)) {
      setView({ ...entry.key, stage: 'notice', message })
      job = undefined
    }
    report('success', message)
  }

  async function start(entry: Job) {
    const conversation = get().getActiveConversation()
    if (!conversation || !isActive(entry)) {
      if (ownsView(entry)) setView(null)
      if (job === entry) job = undefined
      return
    }
    if (get().generating) return
    setView({ ...entry.key, stage: 'running' })
    const matches = captureCompactionSource(conversation)
    const sameConversation = () => isActive(entry) && !get().generating && matches(get().getActiveConversation() ?? undefined)
    try {
      if (entry.request.mode === 'restore') {
        const patch = await prepareManualRestore(conversation, entry.request.checkpointId, usesLedger(conversation.id))
        await savePrepared(entry, { conversation, isCurrent: sameConversation }, patch)
        return
      }

      const { models } = getAgentRuntimePorts()
      const modelId = modelFor(conversation)
      const summaryId = models.forPurpose('summarize') ?? modelId
      const { models: snapshot } = models.snapshot()
      const chatProfile = snapshot.find(model => model.id === modelId)
      const summaryProfile = snapshot.find(model => model.id === summaryId)
      const source: Source = {
        conversation,
        isCurrent: () => {
          if (!sameConversation() || modelFor(conversation) !== modelId
            || (models.forPurpose('summarize') ?? modelId) !== summaryId) return false
          const { models: live } = models.snapshot()
          return live.find(model => model.id === modelId) === chatProfile
            && live.find(model => model.id === summaryId) === summaryProfile
        },
      }
      const candidate = await prepareManualCompaction(conversation, modelId, entry.request, characterNames(), source.isCurrent, usesLedger(conversation.id))
      if (!source.isCurrent()) throw new Error(t('ccr.regenerateSourceChanged'))
      if (!candidate) {
        setView({ ...entry.key, stage: 'notice', message: t('ccr.commandNoHistory') })
        job = undefined
      } else if (entry.request.mode === 'preview') {
        entry.preview = { candidate, source }
        setView({ ...entry.key, stage: 'preview', details: candidate.details })
      } else {
        if (candidate.details.blockingError) throw new Error(candidate.details.blockingError)
        await savePrepared(entry, source, candidate.patch, candidate)
      }
    } catch (error) {
      fail(entry, error)
    }
  }

  return {
    async requestManualCompaction(args: string) {
      const previous = get().manualCompaction
      if (previous?.stage === 'saving') return
      const conversation = get().getActiveConversation()
      if (!conversation) {
        report('info', t('ccr.commandNoHistory'))
        return
      }
      // 活动作业按会话去重，避免双击或重复命令追加模型费用。
      if (previous?.conversationId === conversation.id
        && (previous.stage === 'queued' || previous.stage === 'running')) return
      const key = { id: crypto.randomUUID(), conversationId: conversation.id }
      const request = parseCompactArgs(args)
      if (!request) {
        job = undefined
        setView({ ...key, stage: 'error', message: `${t('ccr.commandSyntax')} ${t('ccr.commandHelp')}` })
        return
      }
      if (request.mode === 'preview' && job?.request.mode === 'preview'
        && request.focus === job.request.focus && request.target === job.request.target
        && job.preview?.source.isCurrent()) return
      const entry: Job = { key, request, isProjectCurrent: captureAgentProject().isCurrent }
      job = entry
      setView({ ...key, stage: 'queued' })
      return start(entry)
    },
    async applyManualCompaction() {
      const entry = job
      if (!entry?.preview || !ownsView(entry) || get().manualCompaction?.stage !== 'preview') return
      const { source, candidate } = entry.preview
      if (candidate.details.blockingError) return
      try {
        await savePrepared(entry, source, candidate.patch, candidate)
      } catch (error) {
        fail(entry, error)
      }
    },
    cancelManualCompaction() {
      if (get().manualCompaction?.stage === 'saving') return
      job = undefined
      setView(null)
    },
    async runQueuedCompaction() {
      if (job && get().manualCompaction?.stage === 'queued') await start(job)
    },
  }
}
