import { planRequestBudget } from '../../core'
import type { AgentMessage } from '../../shared/agent-conversation'
import type { LLMImageInput, ModelProfile } from '../../shared/ipc-channels'
import type { LLMProtocol } from '../../shared/llm-protocols'
import { snapshotModelRequestLimits } from '../../shared/llm-request-budget'
import { providerRequestInput, type ProviderInputMessage } from '../../shared/llm-native-input'

// 首轮规划给正文输出留空间。未指定输出时，主进程仍可用剩余量决定真正的上限。
const CHAT_OUTPUT_RESERVE = 1024
const HARD_COMPACTION_FRACTION = 0.85
const encoder = new TextEncoder()

export function getChatInputLimits(model: ModelProfile) {
  const limits = snapshotModelRequestLimits(model)
  const inputLimit = (outputTokens: number) => planRequestBudget(limits, {
    outputTokens, counting: 'estimated', requiredInputTokens: 0,
  }).inputLimit
  return { preferred: inputLimit(CHAT_OUTPUT_RESERVE), hard: inputLimit(1) }
}

/** 预备阶段只计算本地目标；真正超出厂商边界时按必需内容判定能否发送。 */
export function planAutomaticCompaction(
  required: number, history: number, preferredLimit: number, hardLimit: number,
) {
  const input = required + history
  const stage = required > hardLimit ? 'blocked'
    : needsAutomaticCompaction(input, input, preferredLimit, hardLimit) ? 'compact'
      : input >= Math.ceil(preferredLimit * 0.7) ? 'prepare' : 'normal'
  return {
    stage,
    targetHistoryInput: Math.max(0, Math.floor(preferredLimit * 0.55) - required),
    availableHistoryInput: Math.max(0, hardLimit - required),
  }
}

/** 预测只比较硬上限，实际输入仍使用常规压缩阈值。 */
export function needsAutomaticCompaction(actual: number, projected: number, preferred: number, hard: number): boolean {
  return Math.max(actual, projected) > hard || actual >= Math.ceil(preferred * HARD_COMPACTION_FRACTION)
}

/** 按实际厂商封套计量，同一轮内复用未变化消息的字节数。 */
export function createChatInputMeter(protocol: LLMProtocol | undefined, user: string, images?: LLMImageInput[]) {
  const count = (messages: ProviderInputMessage[]) => {
    const { input, imageTokenAdjustment } = providerRequestInput(protocol, messages, [], true)
    return encoder.encode(JSON.stringify(input)).byteLength + imageTokenAdjustment
  }
  const emptyInput = count([])
  const lengths = new WeakMap<Pick<AgentMessage, 'role' | 'content' | 'images'>, number>()

  return {
    requiredInput: (system: string) => count([{ role: 'system', content: system }, { role: 'user', content: user, images }]),
    historyInput(message: Pick<AgentMessage, 'role' | 'content' | 'images'>) {
      const known = lengths.get(message)
      if (known !== undefined) return known
      // 增量消息均为 user 或 assistant。单条封套减去空封套，再计入与本轮用户消息之间的逗号。
      const { role, content, images: attachments } = message
      const length = count([{ role, content, images: attachments }]) - emptyInput + 1
      lengths.set(message, length)
      return length
    },
  }
}
