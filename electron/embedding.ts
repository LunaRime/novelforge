/**
 * NovelForge 嵌入服务 — 主进程使用
 *
 * 提供文本向量化能力（调用远程 Embedding API）
 * 支持 OpenAI 和 Gemini 两种 Embedding API
 *
 * 注意：向量存储和检索能力已迁移至 vector-store.ts (LanceDB)
 * 本模块仅保留 Embedding API 调用和文本分块功能
 */

import { createHash } from 'node:crypto'
import { t } from '../src/shared/locale'
import type { LLMProtocol } from '../src/shared/llm-protocols'
import { buildOpenAIUrl } from './llm/url-utils'
import { fetchWithTimeout } from './net/fetch-with-timeout'
import { createCredentialCacheFingerprint } from './credentials/cache-fingerprint'

/** 单文本请求缓存，写入超过容量时淘汰最早插入的条目。 */
const queryCache = new Map<string, { vector: number[]; ts: number }>()
const QUERY_CACHE_MAX = 500
const QUERY_CACHE_TTL = 30 * 60 * 1000 // 30 分钟
const fingerprintQueryCredential = createCredentialCacheFingerprint()

// fetch 超时统一由 net/fetch-with-timeout 的默认值（10s）承担 —— 2026-09-25 移出本文件

// ===== Embedding API 调用 =====

/** OpenAI Embedding API */
export async function embedOpenAI(
  texts: string[],
  model: { baseUrl: string; apiKey: string; modelName?: string },
  options?: { strictOrder?: boolean; timeoutMs?: number },
): Promise<number[][]> {
  const embeddingModel = model.modelName || 'text-embedding-3-small'
  const url = buildOpenAIUrl(model.baseUrl, 'embedding')
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${model.apiKey}`,
    },
    body: JSON.stringify({
      model: embeddingModel,
      input: texts,
    }),
  }

  const read = async (res: Response) => {
    if (!res.ok) {
      const text = await res.text()
      throw new Error(t('error.embeddingApiFailed').replace('{provider}', 'OpenAI').replace('{status}', String(res.status)).replace('{err}', text))
    }

    const data = await res.json() as {
      data: Array<{ embedding: number[]; index: number }>
    }

    if (options?.strictOrder) return orderIndexedEmbeddingRows(data?.data, texts.length)
    // 兼容旧索引依赖的代理响应。
    return data.data
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding)
  }
  return options ? fetchWithTimeout(url, init, options.timeoutMs, read) : read(await fetchWithTimeout(url, init))
}

/** 数据行按唯一索引归位。不能证明行对应关系时，交给调用者登记批次不匹配。 */
export function orderIndexedEmbeddingRows(rows: unknown, inputCount: number): number[][] {
  if (!Array.isArray(rows) || rows.length !== inputCount) return []
  const ordered: number[][] = Array.from({ length: inputCount })
  const seen = new Set<number>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') return []
    const { index, embedding } = row as { index: number; embedding: number[] }
    if (!Number.isSafeInteger(index) || index < 0 || index >= inputCount || seen.has(index)) return []
    seen.add(index)
    ordered[index] = embedding
  }
  return ordered
}

/** Gemini Embedding API */
export async function embedGemini(
  texts: string[],
  model: { baseUrl: string; apiKey: string; modelName?: string },
  options?: { taskType?: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY'; timeoutMs?: number },
): Promise<number[][]> {
  const embeddingModel = model.modelName || 'text-embedding-004'
  const baseUrl = model.baseUrl.replace(/\/$/, '')

  // Gemini batchEmbedContents 支持批量
  const url = `${baseUrl}/v1beta/models/${embeddingModel}:batchEmbedContents`
  const requests = texts.map((text) => ({
    model: `models/${embeddingModel}`,
    content: { parts: [{ text }] },
    taskType: options?.taskType ?? 'RETRIEVAL_DOCUMENT',
  }))

  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': model.apiKey,
    },
    body: JSON.stringify({ requests }),
  }

  const read = async (res: Response) => {
    if (!res.ok) {
      const text = await res.text()
      throw new Error(t('error.embeddingApiFailed').replace('{provider}', 'Gemini').replace('{status}', String(res.status)).replace('{err}', text))
    }

    const data = await res.json() as {
      embeddings: Array<{ values: number[] }>
    }

    return data.embeddings.map(e => options ? e?.values : e.values)
  }
  return options ? fetchWithTimeout(url, init, options.timeoutMs, read) : read(await fetchWithTimeout(url, init))
}

/** 统一的 Embedding 调用接口，单文本请求可复用相同来源的缓存。 */
export async function generateEmbeddings(
  texts: string[],
  protocol: LLMProtocol,
  model: { baseUrl: string; apiKey: string; modelName?: string },
): Promise<number[][]> {
  // Anthropic 不提供嵌入 API（协议注册表里它只服务生成）——显式报错，
  // 否则会落入 OpenAI 兼容分支静默打错端点（2026-09-28 加原生协议时收窄）
  if (protocol === 'anthropic') {
    throw new Error('Anthropic protocol has no embeddings API')
  }
  // 空文本处理
  if (texts.length === 0) return []

  // ⚠️ P2 修复：单文本（查询向量）走缓存——同一查询重复向量化此前每次都发 API 请求
  if (texts.length === 1) {
    // 同维向量也可能来自不同模型。缓存键由带盐凭据指纹和请求内容摘要组成。
    const requestHash = createHash('sha256')
      .update(JSON.stringify([protocol, model.baseUrl, model.modelName || '', texts[0]]))
      .digest('hex')
    const key = `${await fingerprintQueryCredential(model.apiKey)}-${requestHash}`
    const hit = queryCache.get(key)
    if (hit && Date.now() - hit.ts < QUERY_CACHE_TTL) {
      return [hit.vector]
    }
    const result = await doGenerate(texts, protocol, model)
    if (result[0] && result[0].length > 0) {
      queryCache.set(key, { vector: result[0], ts: Date.now() })
      if (queryCache.size > QUERY_CACHE_MAX) {
        const oldest = queryCache.keys().next().value
        if (oldest !== undefined) queryCache.delete(oldest)
      }
    }
    return result
  }

  return doGenerate(texts, protocol, model)
}

/** 实际批量生成（批量限制 + 分批循环 + 指数退避重试） */
async function doGenerate(
  texts: string[],
  protocol: 'openai' | 'gemini',
  model: { baseUrl: string; apiKey: string; modelName?: string },
): Promise<number[][]> {
  // 批量限制：每次最多 50 条
  const batchSize = protocol === 'gemini' ? 100 : 50
  const results: number[][] = []

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize)
    // ⚠️ P2 修复：批次级指数退避重试（此前一批失败整体抛出——10 万 chunk 第 30 批失败
    //    → 前 29 批作废，整次导入降级到 LLM 向量化，成本 ×100）
    let embeddings: number[][] | null = null
    for (let attempt = 0; attempt < 3 && !embeddings; attempt++) {
      try {
        embeddings = protocol === 'gemini'
          ? await embedGemini(batch, model)
          : await embedOpenAI(batch, model)
      } catch (e) {
        if (attempt >= 2) throw e
        await new Promise(r => setTimeout(r, 500 * Math.pow(2, attempt)))
      }
    }
    results.push(...(embeddings ?? []))
  }

  return results
}

// ===== 文本分块 =====

/** 将文本按段落分块，每块约 maxChars 字符 */
export function chunkText(
  text: string,
  maxChars: number = 500,
  overlap: number = 50,
): string[] {
  // 先按段落分割
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim().length > 0)

  const chunks: string[] = []
  let currentChunk = ''

  for (const para of paragraphs) {
    // 如果段落本身就超过 maxChars，按句号分割
    if (para.length > maxChars) {
      if (currentChunk) {
        chunks.push(currentChunk.trim())
        currentChunk = ''
      }
      // 按句号分割长段落
      const sentences = para.split(/(?<=[。！？.!?])\s*/)
      let sentenceChunk = ''
      for (const sentence of sentences) {
        if (sentenceChunk.length + sentence.length > maxChars && sentenceChunk.length > 0) {
          chunks.push(sentenceChunk.trim())
          // 保留 overlap
          sentenceChunk = sentenceChunk.slice(-overlap) + sentence
        } else {
          sentenceChunk += sentence
        }
      }
      if (sentenceChunk.trim()) {
        currentChunk = sentenceChunk
      }
      continue
    }

    // 累积段落
    if (currentChunk.length + para.length > maxChars && currentChunk.length > 0) {
      chunks.push(currentChunk.trim())
      // 保留 overlap
      currentChunk = currentChunk.slice(-overlap) + '\n\n' + para
    } else {
      currentChunk += (currentChunk ? '\n\n' : '') + para
    }
  }

  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim())
  }

  return chunks.length > 0 ? chunks : [text.trim()]
}
