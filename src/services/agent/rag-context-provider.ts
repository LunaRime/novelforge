import { captureAgentProject, getAgentRuntimePorts, type AgentRuntimePorts } from './runtime-ports'
/**
 * 有目标章的工作流使用可回源的证据包。无创作时点的知识库查询沿用旧适配器的排序和格式。
 */

import { estimateTokens } from './token-budget'
import { t } from '../../shared/locale'
import type { EvidenceExcerpt, EvidencePurpose } from '../../shared/evidence-retrieval'

// ===== 类型定义 =====

export interface RAGInjectionConfig {
  /** 是否启用 RAG */
  enabled: boolean
  /** 最多获取多少个文本块 */
  maxChunks: number
  /** RAG 内容的最大 token 数 */
  maxTokens: number
  /** 带费用上限的写作流程仅使用词法证据，避免产生未记账的向量调用。 */
  semantic?: boolean
  /** 最低相似度阈值（低于此值的结果被丢弃） */
  similarityThreshold: number
  /** 章节范围过滤（可选） */
  chapterScope?: [number, number]
}

export interface RAGChunk {
  text: string
  score: number
  fileName: string
  docId?: string
  /** 命中通道：vector / fts（FTS 精确匹配豁免相似度阈值） */
  source?: 'vector' | 'fts'
}

export interface RAGInjectionResult {
  chunks: RAGChunk[]
  evidence?: EvidenceExcerpt[]
  /** 格式化后可直接注入提示词的上下文文本 */
  formattedContext: string
  /** 格式化后上下文的 token 数 */
  tokenCount: number
}

export const DEFAULT_RAG_CONFIG: RAGInjectionConfig = {
  enabled: true,
  maxChunks: 5,
  maxTokens: 800,
  similarityThreshold: 0.6,
}

// ===== 核心函数 =====

/**
 * 为用户查询检索相关知识库上下文。
 *
 * @param userQuery 用户查询文本（用于向量化并搜索）
 * @param config RAG 配置
 * @param chapterNumber 当前章节号（用于范围过滤，可选）
 * @returns 检索结果（可能为空）
 */
export async function retrieveContextForQuery(
  userQuery: string,
  config: RAGInjectionConfig = DEFAULT_RAG_CONFIG,
  chapterNumber?: number,
  instance?: AgentRuntimePorts,
  purpose: EvidencePurpose = 'continue',
): Promise<RAGInjectionResult | null> {
  if (!config.enabled || !userQuery.trim()) return null

  const runtime = instance ?? getAgentRuntimePorts()
  const source = captureAgentProject(runtime)
  const vectorConfig = runtime.vectors.snapshot()
  if (chapterNumber && Number.isSafeInteger(chapterNumber) && chapterNumber > 0) {
    // 自动写稿只接受有来源定位的证据。词法读取独立于语义向量开关。
    const preceding = Math.min(chapterNumber - 1, config.chapterScope?.[1] ?? chapterNumber - 1)
    if (preceding < (config.chapterScope?.[0] ?? 1)) return null
    const verified = await runtime.io.invoke('retrieval-v2:query', {
      query: userQuery, purpose, acceptedThroughSeq: preceding,
      mode: config.chapterScope ? 'local' : 'both', localChapters: config.chapterScope ? preceding - config.chapterScope[0] + 1 : 10,
      semantic: config.semantic !== false && vectorConfig.canUseEmbeddingAPI(),
      maxHits: config.maxChunks, maxEvidenceTokens: config.maxTokens,
    }).catch(() => null)
    if (!source.isCurrent() || !verified?.hits?.length) return null
    return { chunks: verified.hits.map(hit => ({ text: hit.text, score: hit.fusionScore, fileName: hit.title, docId: hit.sourceId })),
      evidence: verified.hits, formattedContext: verified.context, tokenCount: verified.tokenCount }
  }

  // 无明确创作时点的知识库查询沿用原适配器。
  if (!vectorConfig.isAnyVectorAvailable()) {
    console.debug('[RAG] 向量功能已全部禁用，跳过 RAG 检索')
    return null
  }

  // 记录当前使用的搜索模式（用于调试）
  if (import.meta.env.DEV) {
    console.debug(
      '[RAG] 搜索模式:',
      vectorConfig.canUseEmbeddingAPI() ? 'hybrid (向量+FTS)' : 'fts (纯文本)',
    )
  }

  try {
    const results: RAGChunk[] = await runtime.io.invoke('kb:search', userQuery, config.maxChunks)

    if (!source.isCurrent() || !results || results.length === 0) {
      return null
    }

    // 过滤低相关度结果（⚠️ P0 修复：FTS 来源豁免阈值——LIKE 精确匹配的 0.5 恒低于 0.6 阈值，
    //    此前默认配置（无 Embedding）下 RAG 静默完全失效；FTS 命中本身保证相关性）
    const filtered = results.filter(
      (r) => r.source === 'fts' || r.score >= config.similarityThreshold,
    )

    if (filtered.length === 0) return null

    // 格式化上下文
    const contextParts: string[] = []
    let totalTokens = 0

    for (let i = 0; i < filtered.length; i++) {
      const chunk = filtered[i]
      // 限制每个 chunk 的 token 数
      const chunkTokens = estimateTokens(chunk.text)
      const budget = config.maxTokens - totalTokens
      if (budget <= 0) break

      let displayText = chunk.text
      if (chunkTokens > budget) {
        // 简单截断（这里用字符近似，因为我们需要快速）
        const ratio = budget / chunkTokens
        let cutPoint = Math.floor(chunk.text.length * ratio)
        // P2-2：截断点前移到最近的句子边界（。！？!?/换行），避免 LLM 拿到半句；
        //   边界太靠前（<30%）时不移动——防止截得过短
        const head = chunk.text.slice(0, cutPoint)
        const lastBoundary = Math.max(
          head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'),
          head.lastIndexOf('!'), head.lastIndexOf('?'), head.lastIndexOf('\n'),
        )
        if (lastBoundary > head.length * 0.3) cutPoint = lastBoundary + 1
        displayText = chunk.text.slice(0, cutPoint).trimEnd() + '…'
      }

      contextParts.push(
        `[${i + 1}] (${chunk.fileName}, ${t('engine.ragRelevance')} ${(chunk.score * 100).toFixed(0)}%)\n${displayText}`,
      )
      totalTokens += estimateTokens(displayText)
    }

    const formattedContext = contextParts.join('\n\n')

    return {
      chunks: filtered,
      formattedContext,
      tokenCount: totalTokens,
    }
  } catch (error) {
    console.warn('[RAG] 检索失败，降级为无 RAG 模式:', error)
    return null
  }
}

/**
 * 为章节写作构建专用的 RAG 查询。
 *
 * 组合多个信息源以提升检索精度。
 */
export function buildChapterRAGQuery(params: {
  chapterNumber: number
  title: string
  keyEvents: string
  characters: string[]
  userGuidance?: string
}): string {
  const parts: string[] = []

  if (params.title) parts.push(params.title)
  if (params.keyEvents) parts.push(params.keyEvents.slice(0, 200))
  if (params.characters.length > 0) {
    parts.push(`${t('engine.ragQueryCharacters')}${params.characters.slice(0, 3).join(', ')}`)
  }
  if (params.userGuidance) {
    parts.push(params.userGuidance.slice(0, 150))
  }

  return parts.join(' ') || t('engine.ragQueryFallback').replace('{n}', String(params.chapterNumber))
}

/**
 * 获取配置的简短摘要（供日志显示）
 */
export function getRAGSummary(result: RAGInjectionResult | null): string {
  if (!result || result.chunks.length === 0) {
    return t('engine.ragNoContext')
  }
  return t('engine.ragSummary')
    .replace('{n}', String(result.chunks.length))
    .replace('{tokens}', String(result.tokenCount))
    .replace('{score}', (result.chunks[0].score * 100).toFixed(0))
}
