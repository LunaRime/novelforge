import { createHash, createSecretKey, type KeyObject } from 'node:crypto'
import type { EmbeddingSpaceId } from '../../src/core'
import type { GlobalConfig, ModelProfile } from '../../src/shared/ipc-channels'
import { resolveModelKey } from '../credentials/resolve'
import { embedGemini, embedOpenAI } from '../embedding'
import { buildOpenAIUrl } from '../llm/url-utils'
import { embedLocal } from '../ollama-embedding'
import { DEFAULT_GLOBAL_CONFIG, GLOBAL_CONFIG_PATH, MODELS_CONFIG_PATH, readJsonFile, readLocalEmbeddingConfig } from '../utils/config-utils'
import { createRetrievalEmbedding, type RetrievalEmbedding } from './vector-embedding'

interface EmbeddingEndpoint {
  baseUrl: string
  modelName: string
  dimensions: number
  modelRevision?: string
  documentPrefix?: string
  queryPrefix?: string
}

type ProviderConfig = EmbeddingEndpoint & (
  | { protocol: 'ollama' }
  | ({ protocol: 'openai' | 'gemini'; profileId?: string } & ({ apiKey: string } | { getApiKey(): string }))
)

const QUERY_TIMEOUT_MS = 5_000
const OPENAI_MODELS = new Map([
  ['text-embedding-3-small', 1536], ['text-embedding-3-large', 3072], ['text-embedding-ada-002', 1536],
])
const GEMINI_MODELS = new Map([
  ['gemini-embedding-001', 3072], ['text-embedding-004', 768],
])
const OLLAMA_MODELS = new Map([
  ['bge-m3', 1024], ['nomic-embed-text', 768], ['nomic-embed-text:v1.5', 768],
  ['mxbai-embed-large', 1024], ['all-minilm', 384],
])

function canonicalBaseUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function ollamaModelName(model: string): string {
  return model.replace(/:latest$/, '')
}

function rolePrefixes(model: string): { documentPrefix: string; queryPrefix: string } {
  if (model === 'nomic-embed-text' || model === 'nomic-embed-text:v1.5') {
    return { documentPrefix: 'search_document: ', queryPrefix: 'search_query: ' }
  }
  if (model === 'mxbai-embed-large') {
    return { documentPrefix: '', queryPrefix: 'Represent this sentence for searching relevant passages: ' }
  }
  return { documentPrefix: '', queryPrefix: '' }
}

/** 显式绑定专用模型，描述符与每次实际发送的端点、模型和任务类型一致。 */
export function createProviderRetrievalEmbedding(config: ProviderConfig): RetrievalEmbedding | null {
  const { protocol, dimensions } = config
  const baseUrl = canonicalBaseUrl(config.baseUrl)
  if (!baseUrl || !Number.isSafeInteger(dimensions) || dimensions < 1 || !config.modelName.trim()) return null
  const modelName = protocol === 'ollama' ? ollamaModelName(config.modelName.trim()) : config.modelName.trim()
  if (!modelName) return null
  const endpoint = protocol === 'openai' ? buildOpenAIUrl(baseUrl, 'embedding')
    : protocol === 'gemini' ? `${baseUrl}/v1beta/models/${modelName}:batchEmbedContents`
      : `${baseUrl}/api/embed`
  // 配置 ID 隔离同端点的路由。凭据引用及真实密钥由独立的缓存轮换逻辑处理。
  const profileId = protocol === 'ollama' ? '' : config.profileId ?? ''
  const endpointFingerprint = createHash('sha256').update(JSON.stringify([endpoint, profileId])).digest('hex')
  const prefixes = protocol === 'ollama' ? rolePrefixes(modelName) : { documentPrefix: '', queryPrefix: '' }
  const providerAdapter = protocol === 'gemini' ? 'gemini-retrieval-task-v1' : `${protocol}-embed-v1`

  return createRetrievalEmbedding({
    providerAdapter, endpointFingerprint, modelId: modelName, modelRevisionOrUnknown: config.modelRevision ?? null,
    dimensions, distanceMetric: 'l2', normalizeVersion: 'unit-l2-v1',
    documentPrefix: config.documentPrefix ?? prefixes.documentPrefix,
    queryPrefix: config.queryPrefix ?? prefixes.queryPrefix, preprocessingVersion: 'prefix-v1',
  }, (inputs, role) => {
    const timeoutMs = role === 'query' ? QUERY_TIMEOUT_MS : undefined
    if (protocol === 'ollama') return embedLocal(inputs, baseUrl, modelName, { strictOrder: true, timeoutMs })
    const apiKey = 'getApiKey' in config ? config.getApiKey() : config.apiKey
    if (!apiKey) return Promise.reject(new Error('Retrieval embedding credential unavailable'))
    const model = { baseUrl, modelName, apiKey }
    if (protocol === 'gemini') {
      const taskType = role === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT'
      return embedGemini(inputs, model, { taskType, timeoutMs })
    }
    return embedOpenAI(inputs, model, { strictOrder: true, timeoutMs })
  })
}

const adapters = new Map<ProviderConfig['protocol'], { embedding: RetrievalEmbedding; credential?: KeyObject }>()

function remember(config: ProviderConfig, requiredSpaceId?: EmbeddingSpaceId): RetrievalEmbedding | null {
  const embedding = createProviderRetrievalEmbedding(config)
  if (!embedding || (requiredSpaceId && requiredSpaceId !== embedding.spaceId)) return null
  let credential: KeyObject | undefined
  if (config.protocol !== 'ollama') {
    const key = 'getApiKey' in config ? config.getApiKey() : config.apiKey
    if (!key) return null
    const bytes = Buffer.from(key)
    credential = createSecretKey(bytes)
    bytes.fill(0)
  }
  const existing = adapters.get(config.protocol)
  if (existing?.embedding.spaceId === embedding.spaceId
    && (credential ? existing.credential?.equals(credential) : !existing.credential)) return existing.embedding
  adapters.set(config.protocol, { embedding, credential })
  return embedding
}

/** 只读现有向量配置；未知维度或空间切换直接让调用方走词法，选择期间没有模型请求。 */
export function resolveRetrievalEmbedding(requiredSpaceId?: EmbeddingSpaceId | null): RetrievalEmbedding | null {
  if (requiredSpaceId === null) return null
  const local = readLocalEmbeddingConfig()
  const fromLocal = () => {
    const dimensions = OLLAMA_MODELS.get(ollamaModelName(local.model.trim()))
    return local.enabled && dimensions ? remember({
      protocol: 'ollama', baseUrl: local.baseUrl, modelName: local.model, dimensions,
    }, requiredSpaceId) : null
  }
  const fromApi = () => {
    const global = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
    const chosen = global?.defaultEmbeddingModelId || global?.defaultModelId
    if (!chosen) return null
    const models = readJsonFile<ModelProfile[]>(MODELS_CONFIG_PATH, [])
    const model = Array.isArray(models) ? models.find(entry => entry?.id === chosen) : undefined
    if (!model || !Array.isArray(model.purposes) || !model.purposes.includes('embedding')
      || typeof model.modelName !== 'string' || typeof model.baseUrl !== 'string') return null
    const { protocol } = model
    if (protocol !== 'openai' && protocol !== 'gemini') return null
    const dimensions = (protocol === 'openai' ? OPENAI_MODELS : GEMINI_MODELS).get(model.modelName.trim())
    return dimensions ? remember({
      protocol, modelName: model.modelName, baseUrl: model.baseUrl, dimensions,
      profileId: model.id, getApiKey: () => resolveModelKey(model),
    }, requiredSpaceId) : null
  }
  return local.preferLocal ? fromLocal() ?? fromApi() : fromApi() ?? fromLocal()
}
