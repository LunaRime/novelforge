import { MAX_PARALLEL_READ_TOOLS } from './tool-scheduling'
import type { RuntimeEvent } from '../../core'
import type { ToolCallInfo } from './agent-engine'

export const segmentSteps = 8
export type TurnReason = 'completed' | 'cancelled' | 'budget' | 'paused' | 'stalled' | 'denied'
  | 'modelError' | 'toolError' | 'parseError' | 'empty' | 'checkWrite' | 'waitingTask'
export type TurnGoal = 'answer' | 'write' | 'proposal' | 'start' | 'workflow'
export interface TurnReceipt {
  requestId: string
  reason: TurnReason
  goal: TurnGoal
  steps: number
  repairs: number
  successful: number
  failed: number
  evidence: string[]
  runIds: string[]
  conversation?: string
  project?: string
  parallel?: number
  autoContinue?: boolean
  operation?: string
  remaining?: number
  allowedTools?: string[]
}

/** 仅识别明确的交付命令。咨询、否定和写作建议不能被升级为授权。 */
export function requestedGoal(text: string): TurnGoal {
  if (/建议|如何|怎么|不要|无需|只读|只需|不修改|\b(?:how|advice|suggest|do not)\b|совет|как |не меняй/i.test(text)) return 'answer'
  if (/启动工作流|启动写作|start (?:a |the )?workflow|запусти процесс/i.test(text)) return 'start'
  if (/完成写作|写完第|finish writing|закончи писать/i.test(text)) return 'workflow'
  if (/生成修改提案|提出修改方案|propose (?:an )?edit|предложи правку/i.test(text)) return 'proposal'
  if (/写入(?!任务)|保存到|修改文件|修改第|并修改|改写第|(?:修改|改写|修正|改动)\s*(?:[一二两三四五六七八九]|\d+)处|\b(?:edit|write to|save to) (?:the )?(?:file|chapter)|измени (?:файл|главу)/i.test(text)) return 'write'
  return 'answer'
}

export function verified(goal: TurnGoal, events: RuntimeEvent[], calls: ToolCallInfo[], request = '', reply = '') {
  if (goal === 'answer') return true
  if (goal === 'proposal') return calls.some(c => c.toolName === 'propose_edit' && c.status === 'completed')
  if (goal === 'workflow') return events.some(e => e.type === 'chapter.draft_written' && !!e.chapterId)
  if (goal === 'start') return events.some(e => e.type === 'workflow.progressed' && !!e.runId)
  // 只计算真正产生变更事件的成功操作。无变化、失败夹带的产物和纯文本承诺均不能抵扣。
  const changes = calls.filter(c => c.status === 'completed' && c.changedTarget)
  const count = request.match(/(?:修改|改写|修正|改动)\s*([一二两三四五六七八九]|\d+)处/)?.[1]
  const required = count === '两' ? 2 : count ? Number(count) || '零一二三四五六七八九'.indexOf(count) : 1
  if (changes.length < required || required < 1) return false
  const target = request.match(/(?:修改文件|写入文件|保存到)\s*[`"'“]([^`"'”\n]+)[`"'”]/)?.[1]
  if (target && changes.filter(c => c.arguments.file_path === target || c.changedTarget === target).length < required) return false
  if (/差异|对比|\bdiff\b|разниц/i.test(request)) {
    const edits = changes.filter(c => c.toolName === 'edit_file')
    return edits.length >= required && edits.every(c => {
      const { old_string: before, new_string: after } = c.arguments
      return typeof before === 'string' && !!before && typeof after === 'string' && before !== after
        && reply.includes(before) && (after ? reply.includes(after) : /删除|移除|delete|удал/i.test(reply))
    })
  }
  return true
}

/** 同一请求及子任务复用同一个计数器。执行槽只用于明确允许并行的读工具。 */
export function createTurn(parallel = MAX_PARALLEL_READ_TOOLS, maxSteps?: number, autoContinue = true, requestId: string = crypto.randomUUID(), consumed = 0) {
  const width = Number.isSafeInteger(parallel) && parallel > 0 ? parallel : MAX_PARALLEL_READ_TOOLS
  const limit = Number.isSafeInteger(maxSteps) && maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined
  let steps = consumed
  let busy = 0
  const queue: Array<() => void> = []
  return {
    requestId, width, autoContinue, limit,
    get steps() { return steps },
    get remaining() { return limit === undefined ? undefined : Math.max(0, limit - steps) },
    claim() {
      if (limit !== undefined && steps >= limit) return false
      steps++
      return true
    },
    async read<T>(run: () => Promise<T>) {
      if (busy < width) busy++
      else await new Promise<void>(resolve => queue.push(resolve))
      try { return await run() }
      finally {
        const next = queue.shift()
        if (next) next()
        else busy--
      }
    },
  }
}
export type TurnControl = ReturnType<typeof createTurn>
