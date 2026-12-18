/**
 * NovelForge Embedding Service — 统一向量嵌入服务
 *
 * 包装 embedding.ts 的低级 API，提供：
 * 1. 缓存层（LRU）：避免重复嵌入相同文本
 * 2. 批量处理：自动分批 + 进度回调
 * 3. 配置管理：模型选择和协议切换
 */

import { generateEmbeddings } from './embedding'
import type { ModelProfile } from '../src/shared/ipc-channels'
import type { ResolvedModelProfile } from './llm/provider.interface'
import { resolveModelKey } from './credentials/resolve'
import { LLMFactory } from './llm/llm-factory'
import { logger } from './utils/logger'
import { safeErrorMessage } from './utils/error-utils'
import { t } from '../src/shared/locale'
import {
  optimizeForEmbedding,
  contentHash,
  type OptimizerConfig,
  type ProgressCallback,
  DEFAULT_OPTIMIZER_CONFIG,
} from './llm-embedding-optimizer'

// ===== 类型定义 =====

export interface EmbeddingConfig {
  modelId: string
  protocol: 'openai' | 'gemini'
  modelName: string
  baseUrl: string
  apiKey: string
  dimensions: number
}

/** LLM 向量化配置 */
export interface LLMEmbeddingConfig {
  /** 是否启用 LLM 向量化 */
  enabled: boolean
  /** 用作向量模型的 LLM 的 ModelProfile */
  model: ModelProfile | null
  /** 输出向量维度（默认 256） */
  dimensions: number
  /** 自定义 prompt 模板（{text} 会被替换为实际文本，{dimensions} 替换为维度） */
  promptTemplate: string
  /** 优化器配置 */
  optimizer: OptimizerConfig
}

export interface EmbeddingResult {
  vector: number[]
  text: string
  tokens: number
  /** 向量来源 */
  source: 'embedding_api' | 'llm' | 'local'
}

// 只估算向量数值载荷，条目数另设上限以约束索引和对象开销。
interface CachedVector {
  vector: number[]
  source: EmbeddingResult['source']
  hits: number
}

class VectorCache extends Map<string, CachedVector> {
  bytes = 0
  evictions = 0
  constructor(private readonly capacity: number, private readonly budget: number) { super() }

  override get(key: string) {
    const found = super.get(key)
    if (found) {
      super.delete(key)
      super.set(key, found)
    }
    return found
  }

  override set(key: string, item: CachedVector): this {
    const previous = super.get(key)
    if (previous) {
      this.bytes -= previous.vector.length * 8
      super.delete(key)
    }
    const cost = item.vector.length * 8
    if (!cost || cost > this.budget) return this
    while (this.size >= this.capacity || this.bytes + cost > this.budget) {
      const oldest = this.entries().next().value
      if (!oldest) break
      this.bytes -= oldest[1].vector.length * 8
      super.delete(oldest[0])
      this.evictions++
    }
    this.bytes += cost
    return super.set(key, item)
  }

  override clear() {
    super.clear()
    this.bytes = this.evictions = 0
  }
}

// ===== Embedding Service =====

/** 默认 LLM 向量化 prompt 模板 */
export const DEFAULT_LLM_EMBEDDING_PROMPT = `请为以下文本生成一个 {dimensions} 维的语义嵌入向量。

文本：
"""
{text}
"""

要求：
1. 输出一个 JSON 对象，格式为 {"vector": [0.1, -0.2, ...]}，数组长度恰好为 {dimensions}
2. 每个值在 -1.0 到 1.0 之间，保留 4 位小数
3. 相似的文本应产生相似的向量分布
4. 重点关注文本的语义内容、情感基调和核心主题`

export class EmbeddingService {
  private config: EmbeddingConfig | null = null
  private llmConfig: LLMEmbeddingConfig = {
    enabled: false,
    model: null,
    dimensions: 256,
    promptTemplate: DEFAULT_LLM_EMBEDDING_PROMPT,
    optimizer: { ...DEFAULT_OPTIMIZER_CONFIG },
  }
  /** 语义去重缓存（content hash → vector） */
  private dedupCache = new VectorCache(5000, 16 * 1024 * 1024)
  private cache = new VectorCache(10_000, 64 * 1024 * 1024)
  private pending = new Map<string, Promise<EmbeddingResult>>()
  private generation = 0
  private shared = 0
  private cacheHits = 0
  private cacheMisses = 0

  /** 配置嵌入服务（专用 Embedding API） */
  configure(config: EmbeddingConfig): void {
    // 同维模型也可能处于不同空间。配置变化后，旧请求只能返回给原调用方。
    const old = this.config
    if (!old || old.modelId !== config.modelId || old.modelName !== config.modelName
      || old.baseUrl !== config.baseUrl || old.protocol !== config.protocol
      || old.dimensions !== config.dimensions || old.apiKey !== config.apiKey) this.clearCache()
    this.config = { ...config }
    logger.info('Embedding', t('log.embedding.apiConfigured')
      .replace('{model}', config.modelName)
      .replace('{protocol}', config.protocol)
      .replace('{dimensions}', String(config.dimensions)))
  }

  /** 获取当前 Embedding API 配置 */
  getConfig(): EmbeddingConfig | null {
    return this.config
  }

  /** 从 ModelProfile 配置 Embedding API（模型须已解析密钥 —— 见 embedding-controller） */
  configureFromModel(model: ResolvedModelProfile): void {
    this.configure({
      modelId: model.id,
      protocol: model.protocol as 'openai' | 'gemini',
      modelName: model.modelName || 'text-embedding-3-small',
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      dimensions: 1536,
    })
  }

  // ===== LLM 向量化配置 =====

  /** 配置 LLM 向量化 */
  configureLLMEmbedding(config: Partial<LLMEmbeddingConfig>): void {
    this.clearCache()
    this.llmConfig = { ...this.llmConfig, ...config }
    const status = this.llmConfig.enabled && this.llmConfig.model
      ? t('log.embedding.llmEnabled')
          .replace('{model}', this.llmConfig.model.modelName)
          .replace('{dimensions}', String(this.llmConfig.dimensions))
      : t('log.embedding.llmDisabled')
    logger.info('Embedding', status)
  }

  /** 获取 LLM 向量化配置 */
  getLLMEmbeddingConfig(): LLMEmbeddingConfig {
    return { ...this.llmConfig }
  }

  /** 是否可以使用 LLM 向量化 */
  canUseLLMEmbedding(): boolean {
    return this.llmConfig.enabled && this.llmConfig.model !== null
  }

  /** 是否可以使用专用 Embedding API */
  canUseEmbeddingAPI(): boolean {
    return this.config !== null
  }

  /**
   * 通过 LLM 生成向量嵌入
   *
   * 调用 LLM chat API，让 LLM 输出固定维度的语义向量。
   * 适用于没有专用 Embedding API 但有 LLM API 的场景。
   */
  async embedWithLLM(
    text: string,
    onProgress?: ProgressCallback,
  ): Promise<EmbeddingResult> {
    if (!this.canUseLLMEmbedding()) {
      throw new Error(t('error.llmVectorizeNotConfigured'))
    }

    // ===== 层3：语义去重缓存 =====
    const generation = this.generation
    const textHash = contentHash(text)
    const cached = this.dedupCache.get(textHash)
    if (cached) {
      cached.hits++
      return { vector: cached.vector, text, tokens: 0, source: 'llm' }
    }

    // 密钥**每次调用现场解析**（v3 §4.4 热轮换）：配置里的 model 来自渲染层回传
    // （`embedding:list-llm-candidates` → `set-llm-config`），那条路刻意不带密钥 —— 值只在主进程里取。
    const model: ResolvedModelProfile = { ...this.llmConfig.model!, apiKey: resolveModelKey(this.llmConfig.model!) }
    const dims = this.llmConfig.dimensions

    // ===== 层1+2：文本优化管道（预处理 + 压缩） =====
    onProgress?.({
      step: t('embedding.stepPreprocess'),
      inputChars: text.length,
      outputChars: 0,
      compressionRate: 0,
    })

    const optimized = optimizeForEmbedding(text, this.llmConfig.optimizer)
    const promptText = optimized.stats.finalChars > 0
      ? optimized.optimizedText
      : text.slice(0, this.llmConfig.optimizer.maxInputChars)

    onProgress?.({
      step: t('embedding.stepOptimized'),
      inputChars: optimized.stats.originalChars,
      outputChars: optimized.stats.finalChars,
      compressionRate: optimized.stats.overallCompression,
    })

    // 构建 prompt（使用优化后的文本）
    const prompt = this.llmConfig.promptTemplate
      .replace(/{dimensions}/g, String(dims))
      .replace(/{text}/g, promptText)

    try {
      const provider = LLMFactory.getProvider(model)

      onProgress?.({ step: t('embedding.stepGenerating'), inputChars: promptText.length, outputChars: 0, compressionRate: optimized.stats.overallCompression })

      // 双重试机制：先尝试 JSON 模式 → 失败则纯文本模式（兼容非 OpenAI API）
      const response = await this.tryGenerateEmbedding(provider, model, prompt, dims)

      if (!response.success) throw new Error(t('error.llmCallFailed').replace('{err}', response.error || t('error.unknownError')))
      if (!response.content?.trim()) throw new Error(t('error.llmEmptyResponse'))

      const vector = this.parseLLMVector(response.content, dims)
      if (vector.every(v => v === 0)) throw new Error(t('error.vectorAllZero').replace('{preview}', response.content.slice(0, 200)))

      if (generation === this.generation) this.dedupCache.set(textHash, { vector, hits: 1, source: 'llm' })

      const tokens = response.usage?.totalTokens || Math.ceil(promptText.length * 0.75)
      return { vector, text, tokens, source: 'llm' }
    } catch (error) {
      throw new Error(t('error.llmVectorizeFailed').replace('{err}', error instanceof Error ? error.message : safeErrorMessage(error)))
    }
  }

  /** 批量 LLM 向量化（去重合并） */
  async embedBatchWithLLM(
    texts: string[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<EmbeddingResult[]> {
    const uniqueMap = new Map<string, { text: string; indices: number[] }>()
    for (let i = 0; i < texts.length; i++) {
      const hash = contentHash(texts[i])
      const e = uniqueMap.get(hash)
      if (e) e.indices.push(i)
      else uniqueMap.set(hash, { text: texts[i], indices: [i] })
    }

    const items = [...uniqueMap.values()]
    const results: EmbeddingResult[] = new Array(texts.length)
    let done = 0
    for (const item of items) {
      try {
        const r = await this.embedWithLLM(item.text)
        for (const idx of item.indices) results[idx] = { ...r, text: texts[idx] }
      } catch {
        for (const idx of item.indices) results[idx] = { vector: [], text: texts[idx], tokens: 0, source: 'llm' }
      }
      done++
      onProgress?.(done, items.length)
    }
    return results
  }

  getDedupCacheStats(): { size: number; totalHits: number } {
    let hits = 0
    for (const [, e] of this.dedupCache) hits += e.hits
    return { size: this.dedupCache.size, totalHits: hits }
  }

  clearDedupCache(): void { this.dedupCache.clear() }

  /**
   * 双重试嵌入生成：兼容所有 API（OpenAI / DeepSeek / 自定义）
   *
   * 尝试 1：使用 response_format: json_object（OpenAI 兼容 API）
   * 尝试 2：移除 response_format，用强力 prompt 约束 JSON 输出（通用兼容）
   */
  private async tryGenerateEmbedding(
    provider: ReturnType<typeof LLMFactory.getProvider>,
    model: ResolvedModelProfile,
    prompt: string,
    dims: number,
  ): Promise<{ success: boolean; content: string; error?: string; usage?: { totalTokens: number } }> {
    // 强力 JSON 约束 system prompt（尝试 2 时使用）
    const STRICT_JSON_SYSTEM = [
      '你是一个文本向量化引擎。',
      '【重要】你必须只输出一个 JSON 对象，格式为 {"vector":[0.1,-0.2,...]}。',
      '不要输出任何解释、说明、代码块标记（```）或额外文字。',
      '只输出纯 JSON。',
    ].join(' ')

    // ==== 尝试 1：response_format json_object ====
    try {
      const res1 = await provider.generate(model, [
        { role: 'system', content: '你是一个文本向量化引擎。只输出纯 JSON，不要任何额外文字。' },
        { role: 'user', content: prompt },
      ], {
        temperature: 0,
        maxTokens: Math.max(4096, dims * 6),
        responseFormat: { type: 'json_object' },
      })

      if (res1.success && res1.content?.trim()) {
        return { success: true, content: res1.content, usage: res1.usage }
      }

      // JSON 模式失败，记录原因
      // res1.error 动态内容可能含 $ → 箭头函数 replacer 防 $& 语义
      logger.debug('Embedding', t('log.embedding.jsonModeFailedTryPlain').replace('{err}', () => res1.error || t('log.embedding.emptyResponse')))
    } catch {
      // provider.generate 抛出异常（如 API 不可达），继续尝试 2
    }

    // ==== 尝试 2：纯文本模式（兼容所有 API） ====
    // 在 prompt 中加强 JSON 输出指令，不依赖 response_format
    const fallbackPrompt = [
      prompt,
      '',
      '【输出格式要求 — 严格遵守】',
      '1. 你只能输出一个 JSON 对象：{"vector": [数字数组]}',
      `2. 数组长度必须恰好为 ${dims}`,
      '3. 每个数字在 -1.0 到 1.0 之间，保留 4 位小数',
      '4. 不要用 ``` 包裹，不要加任何解释',
      '5. 你的整个回复必须是一个可被 JSON.parse 解析的对象',
    ].join('\n')

    const res2 = await provider.generate(model, [
      { role: 'system', content: STRICT_JSON_SYSTEM },
      { role: 'user', content: fallbackPrompt },
    ], {
      temperature: 0,
      maxTokens: Math.max(4096, dims * 6),
      // 不传 responseFormat — 纯文本兼容模式
    })

    if (!res2.success || !res2.content?.trim()) {
      return { success: false, content: '', error: t('embedding.doubleAttemptFailed')
        .replace('{a}', res2.error || t('error.unknownError'))
        .replace('{b}', res2.error || t('log.embedding.emptyResponse')) }
    }

    return { success: true, content: res2.content, usage: res2.usage }
  }

  /**
   * 解析 LLM 返回的向量文本
   *
   * 支持多种 LLM 输出格式：
   * 1. {"vector": [0.1, -0.2, ...]}  — JSON 对象（json_object 模式）
   * 2. [0.1, -0.2, ...]              — 纯数组
   * 3. 混在文字中的数组或数字
   */
  private parseLLMVector(rawContent: string, expectedDims: number): number[] {
    // 策略0：尝试完整 JSON 解析（json_object 模式返回的是对象）
    try {
      const parsed = JSON.parse(rawContent.trim())
      if (parsed && typeof parsed === 'object') {
        // 提取 vector 字段
        if (Array.isArray(parsed.vector)) {
          const nums = (parsed.vector as unknown[]).map(Number).filter((n: number) => !isNaN(n))
          if (nums.length >= expectedDims * 0.8) {
            return this.normalizeVector(nums, expectedDims)
          }
        }
        if (Array.isArray(parsed.embedding)) {
          const nums = (parsed.embedding as unknown[]).map(Number).filter((n: number) => !isNaN(n))
          if (nums.length >= expectedDims * 0.8) {
            return this.normalizeVector(nums, expectedDims)
          }
        }
        // 检查是否是数组本身
        if (Array.isArray(parsed)) {
          const nums = parsed.map(Number).filter(n => !isNaN(n))
          if (nums.length >= expectedDims * 0.8) {
            return this.normalizeVector(nums, expectedDims)
          }
        }
        // 查找对象中任何数组字段
        for (const val of Object.values(parsed)) {
          if (Array.isArray(val) && val.length >= expectedDims * 0.8) {
            const nums = (val as unknown[]).map(Number).filter((n: number) => !isNaN(n))
            return this.normalizeVector(nums, expectedDims)
          }
        }
      }
    } catch {
      // 不是有效 JSON，使用正则提取
    }

    // 策略1：提取 JSON 数组
    const arrayMatch = rawContent.match(/\[([\d\-.,\seE+]+)\]/)
    if (arrayMatch) {
      const nums = arrayMatch[1]
        .split(',')
        .map(s => parseFloat(s.trim()))
        .filter(n => !isNaN(n))
      if (nums.length >= expectedDims * 0.8) {
        return this.normalizeVector(nums, expectedDims)
      }
    }

    // 策略2：提取所有数字
    const allNums = rawContent
      .split(/[,\s\n[\]{}"]+/)
      .map(s => parseFloat(s.trim()))
      .filter(n => !isNaN(n))
    if (allNums.length >= expectedDims * 0.8) {
      return this.normalizeVector(allNums, expectedDims)
    }

    // 策略3：失败，抛出明确错误
    const preview = rawContent.slice(0, 300).replace(/\n/g, ' ')
    const previewText = `${preview}${rawContent.length > 300 ? '...' : ''}`
    throw new Error(
      t('error.vectorExtractFailed')
        .replace('{dims}', String(expectedDims))
        .replace('{preview}', previewText)
    )
  }

  /**
   * 向量归一化：截断/填充到目标维度 + L2 归一化
   */
  private normalizeVector(raw: number[], targetDims: number): number[] {
    let vec = raw.slice(0, targetDims)
    // 不足则补零
    while (vec.length < targetDims) vec.push(0)
    // L2 归一化
    const magnitude = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0))
    if (magnitude > 0) {
      vec = vec.map(v => v / magnitude)
    }
    // 裁剪到 [-1, 1]
    vec = vec.map(v => Math.max(-1, Math.min(1, v)))
    return vec
  }

  /**
   * 单文本嵌入
   *
   * 优先级：Embedding API > LLM 向量化 > 报错
   */
  async embed(text: string, options?: { skipCache?: boolean }): Promise<EmbeddingResult> {
    const hash = this.hashText(text)

    // 检查缓存
    if (!options?.skipCache) {
      const cached = this.cache.get(hash)
      if (cached) {
        this.cacheHits++
        return { vector: cached.vector.slice(), text, tokens: 0, source: cached.source }
      }
    }

    if (options?.skipCache) {
      this.cacheMisses++
      return this.compute(text, hash, this.generation)
    }
    // 在途只按完整原文合并，结算后立即释放，不向复用者重复计费。
    const existing = this.pending.get(text)
    if (existing) {
      this.shared++
      const result = await existing
      return { ...result, vector: result.vector.slice(), tokens: 0 }
    }
    this.cacheMisses++
    const task = this.compute(text, hash, this.generation)
    this.pending.set(text, task)
    try { return await task }
    finally {
      if (this.pending.get(text) === task) this.pending.delete(text)
    }
  }

  private async compute(text: string, hash: string, generation: number): Promise<EmbeddingResult> {
    // 策略1：优先使用专用 Embedding API
    if (this.canUseEmbeddingAPI()) {
      const model = {
        id: this.config!.modelId,
        name: this.config!.modelName,
        modelName: this.config!.modelName,
        baseUrl: this.config!.baseUrl,
        apiKey: this.config!.apiKey,
        protocol: this.config!.protocol,
        maxTokens: 0,
        provider: '' as string,
        purposes: [] as string[],
      } as ResolvedModelProfile

      try {
        const vectors = await generateEmbeddings([text], this.config!.protocol, model)
        const vector = vectors[0] || []
        if (generation === this.generation) this.cache.set(hash, { vector: vector.slice(), source: 'embedding_api', hits: 0 })
        const tokens = Math.ceil(text.length * 0.75)
        return { vector, text, tokens, source: 'embedding_api' }
      } catch (error) {
        logger.warn('Embedding', t('log.embedding.apiFailedTryLlm').replace('{err}', safeErrorMessage(error)))
        // 降级到 LLM 向量化
      }
    }

    // 策略2：LLM 向量化
    if (generation === this.generation && this.canUseLLMEmbedding()) {
      const result = await this.embedWithLLM(text)
      if (generation === this.generation) this.cache.set(hash, { vector: result.vector.slice(), source: result.source, hits: 0 })
      return result
    }

    throw new Error(t('error.embeddingNoMethod'))
  }

  /**
   * 批量文本嵌入
   */
  async embedBatch(
    texts: string[],
    options?: {
      skipCache?: boolean
      onProgress?: (done: number, total: number) => void
    },
  ): Promise<EmbeddingResult[]> {
    if (texts.length === 0) return []
    if (!this.config) throw new Error(t('error.embeddingNoModel'))
    const generation = this.generation
    const protocol = this.config.protocol

    const results: EmbeddingResult[] = []
    const uncached: Array<{ text: string; index: number }> = []

    // 分离缓存命中/未命中
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i]
      if (!options?.skipCache) {
        const hash = this.hashText(text)
        const cached = this.cache.get(hash)
        if (cached) {
          this.cacheHits++
          results[i] = { vector: cached.vector.slice(), text, tokens: 0, source: cached.source }
          continue
        }
      }
      this.cacheMisses++
      uncached.push({ text, index: i })
    }

    // 批量嵌入未缓存的文本
    if (uncached.length > 0) {
      const model = {
        id: this.config.modelId,
        name: this.config.modelName,
        modelName: this.config.modelName,
        baseUrl: this.config.baseUrl,
        apiKey: this.config.apiKey,
        protocol: this.config.protocol,
        maxTokens: 0,
        provider: '' as string,
        purposes: [] as string[],
      } as ResolvedModelProfile

      const batchSize = this.config.protocol === 'gemini' ? 100 : 50
      const totalBatches = Math.ceil(uncached.length / batchSize)

      for (let b = 0; b < uncached.length; b += batchSize) {
        const batch = uncached.slice(b, b + batchSize)
        const batchTexts = batch.map((item) => item.text)

        const vectors = await generateEmbeddings(batchTexts, protocol, model)

        for (let j = 0; j < batch.length; j++) {
          const { text, index } = batch[j]
          const vector = vectors[j] || []
          const tokens = Math.ceil(text.length * 0.75)

          // 存入缓存
          const hash = this.hashText(text)
          if (generation === this.generation) this.cache.set(hash, { vector: vector.slice(), source: 'embedding_api', hits: 0 })

          results[index] = { vector, text, tokens, source: 'embedding_api' as const }
        }

        const batchNum = Math.floor(b / batchSize) + 1
        options?.onProgress?.(
          batchNum,
          totalBatches,
        )
      }
    }

    // 确保结果按原始顺序排列
    return texts.map((_, i) => results[i] || { vector: [], text: texts[i], tokens: 0, source: 'embedding_api' as const })
  }

  /** 获取缓存统计 */
  getCacheStats() {
    const total = this.cacheHits + this.cacheMisses
    return {
      size: this.cache.size,
      vectorBytes: this.cache.bytes + this.dedupCache.bytes,
      evictions: this.cache.evictions + this.dedupCache.evictions,
      dimensions: this.config?.dimensions ?? this.llmConfig.dimensions,
      shared: this.shared,
      hits: this.cacheHits,
      misses: this.cacheMisses,
      hitRate: total > 0 ? this.cacheHits / total : 0,
    }
  }

  /** 清空缓存 */
  clearCache(): void {
    this.generation++
    this.pending.clear()
    this.shared = 0
    this.dedupCache.clear()
    this.cache.clear()
    this.cacheHits = 0
    this.cacheMisses = 0
  }

  /**
   * 文本哈希（⚠️ P3 修复：32 位 djb2 + 长度后缀——两个不同文本同 hash 且同长度时
   * LRU/去重缓存会返回错误向量（静默的错误检索）。升级为 64 位双 djb2 混合 + 长度）
   */
  private hashText(text: string): string {
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b1
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i)
      h1 = Math.imul(h1 ^ char, 16777619)
      h2 = Math.imul(h2 + char, 2654435761)
    }
    h1 >>>= 0
    h2 >>>= 0
    return `${h1.toString(16)}${h2.toString(16)}_${text.length}`
  }
}

/** 全局单例嵌入服务 */
export const embeddingService = new EmbeddingService()
