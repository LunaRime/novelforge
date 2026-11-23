import type { ChatBranchSnapshot } from '../core'

export type ConversationPilotRead =
  | { status: 'legacy' | 'unavailable' | 'deleted' }
  | { status: 'active'; source: ChatBranchSnapshot; archive: string; originals: string | null; recovered?: true;
      activated?: true; pendingWrite?: ConversationPilotWrite }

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
