import { t } from '../../shared/locale'
import type { FileContinuationSource } from '../../shared/ipc-channels'
import { useLLMStore } from '../../stores/llm-store'
import { useVectorConfigStore } from '../../stores/vector-config-store'
import { ipc } from '../ipc-client'
import { readWritingExperience } from '../agent/writing-experience'
import { requestStreamText } from '../llm/request-stream-text'
import { appendOutputLanguage } from '../prompt-templates'
import { formatChapterCharacterRules } from '../characters/chapter-character-context'

export interface FileChapterContinuationInput {
  token: string
  source: FileContinuationSource
  number: number
  title: string
  guidance: string
}

export async function generateFileChapterContinuation({ token, source, number, title, guidance }: FileChapterContinuationInput,
  signal: AbortSignal): Promise<{ content: string; contextRevision: string }> {
  signal.throwIfAborted()
  const modelId = useLLMStore.getState().getModelForPurpose('draft_chapter')
  if (!modelId) throw new Error(t('error.noDefaultModel'))

  // 会话令牌和版本仅用于本地读取和提交，模型只接收创作所需的内容。
  const { previous, settings, blueprint, contextRevision, characterRules } = await ipc.invoke('project:file-editor-continuation-context', token, number, source)
  signal.throwIfAborted()
  const retrieved = await ipc.invoke('retrieval-v2:query', { query: [title, guidance, blueprint.keyEvents].filter(Boolean).join('\n'),
    purpose: 'continue', acceptedThroughSeq: number - 1, mode: 'both', maxEvidenceTokens: 800,
    semantic: useVectorConfigStore.getState().canUseEmbeddingAPI() }, token).catch(() => null)
  signal.throwIfAborted()
  const storyEvidence = retrieved?.context || await ipc.invoke('memory-v2:context', number - 1, token).catch(() => null)
  signal.throwIfAborted()
  const characterEvidence = await ipc.invoke('memory-v2:context', number - 1, token, 'file-characters').catch(() => null)
  signal.throwIfAborted()
  const preference = await readWritingExperience('writing', null, token)
  signal.throwIfAborted()
  const characterConstraints = formatChapterCharacterRules(characterRules)
  const content = await requestStreamText({ modelId, stream: true, messages: [
    { role: 'system', content: appendOutputLanguage([t('project.fileEditorContinuationPrompt'), preference].filter(Boolean).join('\n\n')) },
    { role: 'user', content: JSON.stringify({ number, title, guidance, previous, settings, blueprint,
      ...(storyEvidence ? { storyEvidence } : {}),
      ...(characterEvidence ? { characterEvidence } : {}),
      ...(characterConstraints ? { characterConstraints } : {}),
    }) },
  ] }, signal)
  signal.throwIfAborted()
  if (!content.trim()) throw new Error(t('project.fileEditorContinuationFailed'))
  return { content, contextRevision }
}
