import type { AgentMessage } from '../../shared/agent-conversation'

export type CompactRequest =
  | { mode: 'commit' | 'preview'; focus?: string; target?: number }
  | { mode: 'restore'; checkpointId: string }

/** 生成中也允许单独派发压缩命令；其他草稿继续沿用发送键的停止行为。 */
export function isCompactCommand(input: string): boolean {
  return /^\/compact(?:\s|$)/u.test(input.trimStart())
}

export function parseCompactArgs(input: string): CompactRequest | null {
  if (input.length > 4096) return null
  const tokens: string[] = []
  // 必须从当前位置吃完每个参数，未闭合引号和粘连的参数不会被当作普通正文。
  let rest = input.trim()
  while (rest) {
    const match = /^(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?=\s|$)/u.exec(rest)
    if (!match) return null
    tokens.push(match[1] ?? match[2] ?? match[3])
    rest = rest.slice(match[0].length).trimStart()
  }

  let mode: 'commit' | 'preview' = 'commit'
  let focus: string | undefined
  let target: number | undefined
  const seen = new Set<string>()
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (seen.has(token)) return null
    seen.add(token)
    switch (token) {
      case '--preview':
        mode = 'preview'
        break
      case '--focus': {
        const value = tokens[++index]?.trim()
        if (!value || value.startsWith('--') || [...value].length > 1000) return null
        focus = value
        break
      }
      case '--target': {
        const value = tokens[++index]
        if (!value || !/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) return null
        target = Number(value)
        break
      }
      case '--restore':
        return index === 0 && tokens.length === 2 && /^[a-z0-9][a-z0-9_-]{0,79}$/iu.test(tokens[1])
          ? { mode: 'restore', checkpointId: tokens[1] }
          : null
      default:
        return null
    }
  }
  return { mode, ...(focus !== undefined ? { focus } : {}), ...(target !== undefined ? { target } : {}) }
}

/** 只找连续闭合的旧回合；未完成回合是边界，最近两个闭合回合保留原文。 */
export function planClosedCompactionRange(messages: AgentMessage[]) {
  const turns: Array<{ start: number; end: number; complete: boolean }> = []
  let start = -1
  let replied = false
  let blocked = false
  for (let index = 0; index <= messages.length; index++) {
    const message = messages[index]
    if (!message || message.role === 'user') {
      if (start >= 0) turns.push({ start, end: index, complete: replied && !blocked })
      start = index
      replied = false
      blocked = false
    }
    if (!message || start < 0) continue
    if (message.role === 'assistant' && !message.error && message.content.trim()) replied = true
    // 中途出现的系统消息所在回合继续保留，以免恢复时改变系统与正文的相对顺序。
    blocked ||= message.role === 'system' || message.streaming === true
      || (message.toolCalls ?? []).some(call => call.status !== 'completed' && call.status !== 'failed')
  }

  let available = turns.reduce((count, turn) => count + Number(turn.complete), -2)
  const first = turns[0]?.start ?? 0
  const ends: number[] = []
  for (const turn of turns) {
    if (available <= 0 || !turn.complete) break
    ends.push(turn.end)
    available--
  }
  return { first, ends }
}

/** 预算以当前请求为准；空闲阶段的计划仅提供已确认的回合边界。 */
export function selectClosedCompactionBatch(messages: AgentMessage[], canTake?: (turn: AgentMessage[]) => boolean,
  planned = planClosedCompactionRange(messages)) {
  const { first, ends } = planned
  let end = first
  for (const next of ends) {
    if (canTake && !canTake(messages.slice(end, next))) break
    end = next
  }
  return { batch: messages.slice(first, end), rest: [...messages.slice(0, first), ...messages.slice(end)], startIndex: first }
}
