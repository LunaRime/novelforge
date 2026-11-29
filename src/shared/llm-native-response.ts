import type { LLMToolCall, LLMToolDefinition } from './ipc-channels'
import { LLMNativeInputError } from './llm-native-input'

/** 保存原生调用身份和必须由续行请求带回的协议签名。 */
export function readNativeToolCall(id: unknown, name: unknown, args: unknown, thoughtSignature?: unknown): LLMToolCall | null {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name.trim()) return null
  try {
    const decoded: unknown = typeof args === 'string' ? JSON.parse(args) : args
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null
    return { id, name, arguments: decoded as Record<string, unknown>,
      ...(typeof thoughtSignature === 'string' ? { thoughtSignature } : {}) }
  } catch {
    return null
  }
}

/** 将完整的原生工具调用交给 Agent 现有的文本协议。无法解析的调用交由厂商适配器报错。 */
export function nativeToolCallXml(name: unknown, args: unknown): string | null {
  const call = readNativeToolCall('text', name, args)
  if (!call) return null
  // 参数正文可能引用工具标签、思考标签或 DSML。JSON 转义后，解析器只看到外层标签。
  const payload = JSON.stringify({ name: call.name, arguments: call.arguments }).replace(/</g, '\\u003c')
  return `<tool_call>${payload}</tool_call>`
}

/** 交付前整组核对，避免重复 ID 或未声明工具先执行、续行才发现错误。 */
export function assertNativeToolCalls(calls: LLMToolCall[], tools?: LLMToolDefinition[]): void {
  const declared = tools?.length ? new Set(tools.map(tool => tool.name)) : undefined
  const ids = new Set<string>()
  for (const call of calls) {
    if (ids.has(call.id) || (declared && !declared.has(call.name))) throw new LLMNativeInputError()
    ids.add(call.id)
  }
}
