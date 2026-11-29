import type { ChatBranchSnapshot } from '../core'

export type ConversationPilotRead =
  | { status: 'legacy' | 'unavailable' | 'deleted' }
  | { status: 'active'; source: ChatBranchSnapshot; archive: string; originals: string | null; recovered?: true;
      activated?: true; pendingWrite?: ConversationPilotWrite; workset?: ConversationWorksetView }

/** 已核验的临时工作集投影，回执内容仍经会话授权通道单独读取。 */
export interface ConversationWorksetView {
  taskId: string
  status: 'active' | 'archived'
  revision: number
  goal: string
  toolReceiptCount: number
  nextSteps: string[]
  unresolved: string[]
}

export interface ConversationPilotWrite {
  source: ChatBranchSnapshot
  operationId: string
  /** null 记录逻辑删除，原文及历史事件保留。 */
  archive: string | null
  /** 未提供时沿用当前分卷；null 表示移除分卷视图。 */
  originals?: string | null
  checkpoint?: { id: string; batch: number; summary: string; facts: readonly string[] }
}

export interface ConversationPilotFork {
  source: ChatBranchSnapshot
  childId: string
  operationId: string
  title: string
  /** 从当前可见消息的零基位置分叉，null 表示复制当前视图。 */
  through: number | null
}

export type ConversationPilotWriteResult =
  | { status: 'saved'; source: ChatBranchSnapshot }
  | { status: 'conflict' | 'unavailable' | 'invalid' }

/** 旧归档随已提交批次保存的待处理候选，启用账本时按来源会话核验。 */
export interface LegacyCompactionExperience {
  conversationId: string
  /** 与旧归档压缩锚点同口径，记录生成该候选时读取的原文字节。 */
  originalHash: string
  facts: readonly string[]
}

export function normalizeLegacyCompactionFacts(values: readonly unknown[]): string[] {
  const facts = new Set<string>()
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) facts.add(value.trim())
  }
  // 沿用旧共享记忆的条数上限，最早的候选优先让位给后续事实。
  return [...facts].slice(-50)
}
