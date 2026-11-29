import type { LLMImageInput, LLMToolCall, LLMToolDefinition } from './ipc-channels'
import type { LLMProtocol } from './llm-protocols'
import { providerTextInput } from './llm-text-input'
import { t } from './locale'

export type ProviderInputMessage = {
  role: string
  content: string
  images?: LLMImageInput[]
  toolCalls?: LLMToolCall[]
  toolCallId?: string
}

type ToolResult = { id: string; name: string; content: string }
type InputTurn = { role: string; content: string; images: LLMImageInput[]; calls: LLMToolCall[]; results?: ToolResult[] }

export class LLMNativeInputError extends Error {
  readonly code = 'invalid_request_input' as const

  constructor() {
    super(t('error.llmInvalidNativeInput'))
  }
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const IMAGE_TOKEN_RESERVE = 16384
const functionName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const roles = new Set(['system', 'user', 'assistant', 'tool'])
const textPart = (text: string) => text ? [{ type: 'text', text }] : []

export function isLlmImage(image: LLMImageInput): boolean {
  if (!image || !['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)
    || typeof image.base64 !== 'string' || image.base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
    || image.base64.length < 16 || image.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64)) return false
  // 只解码固定长度的文件头，拒绝把其他格式伪装成已声明的图片。
  const header = atob(image.base64.slice(0, 16))
  if (image.mimeType === 'image/png') return header.startsWith('\x89PNG\r\n\x1a\n')
  if (image.mimeType === 'image/jpeg') return header.startsWith('\xff\xd8\xff')
  return header.startsWith('RIFF') && header.slice(8) === 'WEBP'
}

/** 每组调用与结果连续出现，保留并发调用 ID 和结果原有顺序。 */
function buildTurns(messages: ProviderInputMessage[], acceptsImages: boolean): { turns: InputTurn[]; images: LLMImageInput[] } {
  const turns: InputTurn[] = []
  const outstanding = new Map<string, string>()
  const seen = new Set<string>()
  const images: LLMImageInput[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      const id = message.toolCallId ?? ''
      const name = outstanding.get(id)
      if (!name || message.images?.length || message.toolCalls?.length) throw new LLMNativeInputError()
      const previous = turns.at(-1)!
      previous.results ??= []
      previous.results.push({ id, name, content: message.content })
      outstanding.delete(id)
      continue
    }
    if (outstanding.size || message.toolCallId !== undefined) throw new LLMNativeInputError()
    const messageImages = message.images ?? []
    const calls = message.toolCalls ?? []
    if (messageImages.length && (!acceptsImages || message.role !== 'user')) throw new LLMNativeInputError()
    if (calls.length && message.role !== 'assistant') throw new LLMNativeInputError()
    for (const image of messageImages) {
      if (!isLlmImage(image)) throw new LLMNativeInputError()
      images.push(image)
    }
    for (const call of calls) {
      if (!call || typeof call.id !== 'string' || !call.id || seen.has(call.id)
        || typeof call.name !== 'string' || !functionName.test(call.name)
        || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) throw new LLMNativeInputError()
      seen.add(call.id)
      outstanding.set(call.id, call.name)
    }
    turns.push({ role: message.role, content: message.content, images: messageImages, calls })
  }
  if (outstanding.size) throw new LLMNativeInputError()
  return { turns, images }
}

function toolDefinitions(protocol: LLMProtocol | undefined, tools: readonly LLMToolDefinition[]) {
  if (!tools.length) return {}
  const functions = tools.map(tool => {
    if (!tool || typeof tool.name !== 'string' || !functionName.test(tool.name)
      || (tool.description !== undefined && typeof tool.description !== 'string')
      || (tool.parameters !== undefined && (!tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)))) {
      throw new LLMNativeInputError()
    }
    const { name, description, parameters } = tool
    return { name, description, parameters: parameters ?? { type: 'object' } }
  })
  // Gemini 的 parameters 使用 OpenAPI 枚举。原始 JSON Schema 放在专用字段，保留关键字和小写类型值。
  if (protocol === 'gemini') return { tools: [{ functionDeclarations: functions.map(({ name, description, parameters }) => ({
    name, description, parametersJsonSchema: parameters,
  })) }] }
  if (protocol === 'anthropic') return { tools: functions.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) }
  return { tools: functions.map(definition => ({ type: 'function', function: definition })) }
}

function openAIInput(turns: InputTurn[]) {
  return { messages: turns.flatMap(({ role, content, images, calls, results }) => [
    { role, content: images.length ? [...textPart(content), ...images.map(image => ({ type: 'image_url',
      image_url: { url: `data:${image.mimeType};base64,${image.base64}`, detail: 'low' } }))] : content,
    ...(calls.length ? { tool_calls: calls.map(call => ({ id: call.id, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}) },
    ...results?.map(result => ({ role: 'tool', tool_call_id: result.id, content: result.content })) ?? [],
  ]) }
}

function anthropicInput(turns: InputTurn[]) {
  const system = turns.filter(turn => turn.role === 'system').map(turn => turn.content).join('\n\n')
  return { system: system || undefined, messages: turns.filter(turn => turn.role !== 'system').flatMap(({ role, content, images, calls, results }) => [
    { role, content: images.length || calls.length ? [
      ...textPart(content),
      ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 } })),
      ...calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })),
    ] : content },
    ...results ? [{ role: 'user', content: results.map(result => ({ type: 'tool_result', tool_use_id: result.id, content: result.content })) }] : [],
  ]) }
}

function geminiInput(turns: InputTurn[]) {
  const system = turns.filter(turn => turn.role === 'system').map(turn => turn.content).join('\n\n')
  return { systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents: turns.filter(turn => turn.role !== 'system').flatMap(({ role, content, images, calls, results }) => [
      { role: role === 'assistant' ? 'model' : 'user', parts: [
        ...content ? [{ text: content }] : [],
        ...images.map(image => ({ inlineData: { mimeType: image.mimeType, data: image.base64 } })),
        ...calls.map(call => ({ functionCall: { id: call.id, name: call.name, args: call.arguments }, thoughtSignature: call.thoughtSignature })),
      ] },
      ...results ? [{ role: 'user', parts: results.map(result => ({ functionResponse: { id: result.id, name: result.name,
        response: { output: result.content } } })) }] : [],
    ]),
  }
}

/** 生成出站封套和对应预算。对图片额外保留视觉 token，避免小尺寸高压缩图片按正文计量低估。 */
export function providerRequestInput(
  protocol: LLMProtocol | undefined, messages: ProviderInputMessage[], tools: readonly LLMToolDefinition[] = [], acceptsImages = false,
) {
  if (!Array.isArray(messages) || !Array.isArray(tools) || messages.some(message => !message || !roles.has(message.role)
    || typeof message.content !== 'string' || (message.images !== undefined && !Array.isArray(message.images))
    || (message.toolCalls !== undefined && !Array.isArray(message.toolCalls)))) throw new LLMNativeInputError()
  if (!tools.length && !messages.some(message => message.role === 'tool' || message.images || message.toolCalls || message.toolCallId)) {
    // IPC 的静态类型不校验运行时对象，文本兼容路径只转发声明过的字段。
    return { input: providerTextInput(protocol, messages.map(({ role, content }) => ({ role, content }))), imageTokenAdjustment: 0 }
  }
  const { turns, images } = buildTurns(messages, acceptsImages)
  const input = protocol === 'anthropic' ? anthropicInput(turns) : protocol === 'gemini' ? geminiInput(turns) : openAIInput(turns)
  // Base64 是传输编码。协议只把解码后的图像送到视觉模型。
  const imageTokenAdjustment = images.reduce((cost, image) => cost + IMAGE_TOKEN_RESERVE - image.base64.length, 0)
  return { input: { ...input, ...toolDefinitions(protocol, tools) }, imageTokenAdjustment }
}
