import { useEffect, useMemo, useState } from 'react'
import { resolveChatModelId, useAgentStore } from '../../../stores/agent-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { useThinkingStore } from '../../../stores/thinking-store'
import { thinkingLevelSpec } from '../../../shared/thinking-level'
import { snapshotModelRequestLimits } from '../../../shared/llm-request-budget'
import { buildAgentSystemSegments, buildAgentSystemSegmentsAsync, type AgentSystemSegmentsAsync } from '../../../services/agent/context-builder'
import { resolveContextPolicyFor } from '../../../services/agent/context-policy'
import { computeContextUsage } from '../../../services/agent/context-usage'
import { useAgentComposerDraft, useAgentPanelScope } from './agent-panel-session'
import ContextBudgetBar from './ContextBudgetBar'

export default function ConversationContextBudget({ onlyWhenOpen = false }: { onlyWhenOpen?: boolean }) {
  const projectSession = useProjectStore(s => s.projectSession)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const open = useAgentStore(s => s.contextDetails?.projectSession === projectSession
    && s.contextDetails.projectPath === projectPath && s.contextDetails.conversationId === s.activeConversationId)

  // 空会话只有主动查看时才读取分段，沿用活跃对话的同一份使用量口径。
  return onlyWhenOpen && !open ? null : <BudgetBar open={open} />
}

function BudgetBar({ open }: { open: boolean }) {
  const scope = useAgentPanelScope()
  const conversation = useAgentStore(s => s.conversations.find(c => c.id === s.activeConversationId) ?? null)
  const setOpen = useAgentStore(s => s.setContextDetailsOpen)
  const sendObservation = useAgentStore(s => conversation ? s.sendObservations[conversation.id] : undefined)
  const tokenEngineDegraded = useAgentStore(s => s.tokenEngineDegraded)
  const [draft] = useAgentComposerDraft()
  const mode = useThinkingStore(s => thinkingLevelSpec(s.level).agentMode)
  const model = useLLMStore(s => {
    const id = resolveChatModelId(conversation, mode)
    return s.models.find(candidate => candidate.id === id)
  })
  const modelId = model?.id
  const budgets = useMemo(() => {
    const policy = resolveContextPolicyFor(modelId)
    return { toolBudgetTokens: policy.toolBudgetTokens, m1BudgetTokens: policy.m1BudgetTokens, l1BudgetTokens: policy.l1BudgetTokens }
  }, [modelId])
  const source = JSON.stringify([scope, conversation?.id, mode, modelId, conversation?.rollingSummary, conversation?.rollingSummaryInvalidated])
  const [loaded, setLoaded] = useState<{ source: string; segments: AgentSystemSegmentsAsync } | null>(null)

  useEffect(() => {
    if (!modelId) return
    let cancelled = false
    // 明细是本地预估，避免触发自动召回或把查看命令计为模型输入。
    buildAgentSystemSegmentsAsync(mode, '', budgets)
      .then(segments => { if (!cancelled) setLoaded({ source, segments }) })
      .catch(() => { /* 记忆读取失败时继续使用同步分段。 */ })
    return () => { cancelled = true }
  }, [budgets, mode, modelId, source])

  if (!model) return null

  const asyncSegments = loaded?.source === source ? loaded.segments : null
  const syncSegments = asyncSegments ? null : buildAgentSystemSegments(mode, budgets)
  const usage = computeContextUsage({
    base: asyncSegments?.base ?? syncSegments?.base ?? '',
    memory: asyncSegments
      ? [asyncSegments.memoryResident, asyncSegments.memoryM2, asyncSegments.memoryM1].filter(Boolean).join('\n\n---\n\n')
      : syncSegments?.memory ?? '',
    historyMessages: (conversation?.messages ?? []).filter(m => m.role !== 'system' && !m.error),
    currentContent: draft,
    modelMax: snapshotModelRequestLimits(model).contextWindow,
    segments: asyncSegments?.segments ?? syncSegments?.segments,
    historySentTokens: sendObservation?.historySentTokens,
    historyPanelTokens: sendObservation?.panelHistoryTokens,
    providerInput: sendObservation?.providerInput?.modelId === model.id ? sendObservation.providerInput : undefined,
    prefix: sendObservation?.prefix,
  })

  return <ContextBudgetBar usage={usage} tokenEngineDegraded={tokenEngineDegraded} open={open} onOpenChange={setOpen} />
}
