import type { LLMProtocol } from './llm-protocols'

type TextMessage = { role: string; content: string }

export function openAITextInput(messages: TextMessage[]) {
  return { messages }
}

export function anthropicTextInput(messages: TextMessage[]) {
  const systemParts = messages.filter(message => message.role === 'system').map(message => message.content)
  return {
    messages: messages.filter(message => message.role !== 'system')
      .map(message => ({ role: message.role === 'assistant' ? 'assistant' as const : 'user' as const, content: message.content })),
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
  }
}

export function toGeminiContents(messages: TextMessage[]) {
  const systemParts: string[] = []
  const contents: Array<{ role: string; parts: Array<{ text: string }> }> = []
  for (const message of messages) {
    if (message.role === 'system') {
      // 多条 system 按前缀顺序合并，保留角色指令和静态上下文。
      systemParts.push(message.content)
    } else {
      contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] })
    }
  }
  return { contents, systemInstruction: systemParts.length > 0 ? systemParts.join('\n\n') : undefined }
}

export function geminiTextInput(messages: TextMessage[]) {
  const { contents, systemInstruction } = toGeminiContents(messages)
  return {
    contents,
    ...(systemInstruction ? { systemInstruction: { parts: [{ text: systemInstruction }] } } : {}),
  }
}

/** 渲染端规划与厂商适配器共用输入封套，保留各协议的消息结构。 */
export function providerTextInput(protocol: LLMProtocol | undefined, messages: TextMessage[]) {
  if (protocol === 'anthropic') return anthropicTextInput(messages)
  if (protocol === 'gemini') return geminiTextInput(messages)
  return openAITextInput(messages)
}
