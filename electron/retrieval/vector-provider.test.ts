// @vitest-environment node
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import { fetchWithTimeout } from '../net/fetch-with-timeout'
import { __setConfigFilesForTest, GLOBAL_CONFIG_PATH, MODELS_CONFIG_PATH } from '../utils/config-utils'
import { createProviderRetrievalEmbedding, resolveRetrievalEmbedding } from './vector-provider'

const credentials = vi.hoisted(() => ({ key: 'embedding-test-key' }))
vi.mock('../credentials/resolve', () => ({ resolveModelKey: () => credentials.key }))

type Request = { url?: string; key?: string; body: Record<string, unknown> }

describe('检索的真实 HTTP 嵌入适配器', () => {
  let server: Server
  let baseUrl: string
  let requests: Request[]
  let response: (request: Request) => unknown
  let stallResponse: boolean

  beforeEach(async () => {
    credentials.key = 'embedding-test-key'
    requests = []
    stallResponse = false
    response = () => ({})
    server = createServer(async (req, res) => {
      const parts: Buffer[] = []
      for await (const part of req) parts.push(Buffer.from(part))
      const request = {
        url: req.url, key: req.headers.authorization ?? String(req.headers['x-goog-api-key']),
        body: JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>,
      }
      requests.push(request)
      res.setHeader('Content-Type', 'application/json')
      if (stallResponse) { res.flushHeaders(); return }
      res.end(JSON.stringify(response(request)))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test server address')
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
  })

  it('收到响应头后仍对停滞的响应正文执行同一截止时间', async () => {
    stallResponse = true
    await expect(fetchWithTimeout(baseUrl, { method: 'POST', body: '{}' }, 300, res => res.json()))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(requests).toHaveLength(1)
  })

  it('OpenAI 按唯一索引对齐乱序行，拒绝重复索引', async () => {
    const embedding = createProviderRetrievalEmbedding({
      protocol: 'openai', modelName: 'test-model', baseUrl, dimensions: 2, apiKey: credentials.key,
    })!
    response = () => ({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [2, 0] }] })
    expect(await embedding.embedDocuments(['a', 'b'])).toEqual([{ vector: [1, 0] }, { vector: [0, 1] }])
    expect(requests[0]).toMatchObject({ url: '/v1/embeddings', body: { input: ['a', 'b'], model: 'test-model' } })
    response = () => ({ data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] })
    expect(await embedding.embedDocuments(['c', 'd'])).toEqual([
      { reason: 'embedding-batch-mismatch' }, { reason: 'embedding-batch-mismatch' },
    ])
  })

  it('Gemini 文档与查询使用各自的检索任务和缓存', async () => {
    const embedding = createProviderRetrievalEmbedding({
      protocol: 'gemini', modelName: 'gemini-embedding-001', baseUrl, dimensions: 2, apiKey: credentials.key,
    })!
    response = ({ body }) => {
      const request = (body.requests as Array<{ taskType: string }>)[0]
      return { embeddings: [{ values: request.taskType === 'RETRIEVAL_QUERY' ? [0, 1] : [1, 0] }] }
    }
    expect(await embedding.embedDocuments(['同一内容'])).toEqual([{ vector: [1, 0] }])
    expect(await embedding.embedQuery('同一内容')).toEqual({ vector: [0, 1] })
    expect(await embedding.embedQuery('同一内容')).toEqual({ vector: [0, 1] })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ url: '/v1beta/models/gemini-embedding-001:batchEmbedContents' })
  })

  it('Ollama 保留输入位置，已知模型使用文档和查询前缀', async () => {
    const embedding = createProviderRetrievalEmbedding({
      protocol: 'ollama', modelName: 'nomic-embed-text', baseUrl, dimensions: 2,
    })!
    response = ({ body }) => ({ embeddings: (body.input as string[]).map(input =>
      input.endsWith('坏向量') ? null : input.startsWith('search_query: ') ? [0, 1] : [1, 0]) })
    expect(await embedding.embedDocuments(['原文', '坏向量', '后一块'])).toEqual([
      { vector: [1, 0] }, { reason: 'invalid-vector' }, { vector: [1, 0] },
    ])
    expect(await embedding.embedQuery('原文')).toEqual({ vector: [0, 1] })
    expect(requests.map(request => request.body.input)).toEqual([
      ['search_document: 原文', 'search_document: 坏向量', 'search_document: 后一块'], ['search_query: 原文'],
    ])
  })

  it('配置选择不发请求，旧空间不被同维模型替代且密钥轮换不复用查询缓存', async () => {
    const profile = { id: 'remote', modelName: 'text-embedding-3-small', provider: 'openai', contextWindow: 8192,
      name: 'Embedding', protocol: 'openai', baseUrl, maxTokens: 0, purposes: ['embedding'], apiKeyRef: 'TEST_KEY' } satisfies ModelProfile
    function configure(modelName: string, localEnabled = false, id = profile.id) {
      __setConfigFilesForTest(new Map<string, unknown>([
        [GLOBAL_CONFIG_PATH, { defaultEmbeddingModelId: id, localEmbedding: {
          enabled: localEnabled, model: 'bge-m3', baseUrl, preferLocal: true,
        } }],
        [MODELS_CONFIG_PATH, [{ ...profile, id, modelName }]],
      ]))
    }
    configure(profile.modelName)
    const previous = resolveRetrievalEmbedding()!
    response = ({ key }) => ({ data: [{ index: 0, embedding: [key === 'Bearer rotated' ? -1 : 1, ...Array(1535).fill(0)] }] })
    expect(requests).toHaveLength(0)
    expect(await previous.embedQuery('same')).toMatchObject({ vector: expect.arrayContaining([1]) })
    credentials.key = 'rotated'
    expect(await resolveRetrievalEmbedding(previous.spaceId)!.embedQuery('same'))
      .toMatchObject({ vector: expect.arrayContaining([-1]) })
    configure(profile.modelName, false, 'alternate-profile')
    expect(resolveRetrievalEmbedding(previous.spaceId)).toBeNull()
    expect(resolveRetrievalEmbedding()?.spaceId).not.toBe(previous.spaceId)
    configure('text-embedding-ada-002', true)
    expect(resolveRetrievalEmbedding(previous.spaceId)).toBeNull()
    expect(resolveRetrievalEmbedding()!.descriptor.providerAdapter).toBe('ollama-embed-v1')
    expect(requests).toHaveLength(2)
  })
})
