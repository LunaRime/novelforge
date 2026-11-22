import { describe, expect, it } from 'vitest'
import { identifyEmbeddingSpace, type EmbeddingSpaceDescriptor } from './embedding-space'

const original: EmbeddingSpaceDescriptor = {
  providerAdapter: 'openai',
  endpointFingerprint: 'endpoint-a',
  modelId: 'model-a',
  modelRevisionOrUnknown: null,
  dimensions: 1024,
  distanceMetric: 'l2',
  normalizeVersion: 'l2-v1',
  documentPrefix: '',
  queryPrefix: 'query: ',
  preprocessingVersion: 'v1',
}

describe('向量空间身份', () => {
  it.each([
    { providerAdapter: 'ollama' },
    { endpointFingerprint: 'endpoint-b' },
    { modelId: 'model-b' },
    { modelRevisionOrUnknown: 'second' },
    { distanceMetric: 'cosine' },
    { normalizeVersion: 'l2-v2' },
    { documentPrefix: 'passage: ' },
    { queryPrefix: 'query:' },
    { preprocessingVersion: 'v2' },
  ] satisfies Array<Partial<EmbeddingSpaceDescriptor>>)('同维配置变更 %j 产生独立空间', changes => {
    expect(identifyEmbeddingSpace({ ...original, ...changes })).not.toEqual(identifyEmbeddingSpace(original))
  })

  it('字段传入顺序不改变身份，缺少来源的旧向量没有空间 ID', () => {
    const { modelId, ...rest } = original
    expect(identifyEmbeddingSpace({ ...rest, modelId })).toEqual(identifyEmbeddingSpace(original))
    expect(identifyEmbeddingSpace(original)).toMatch(/^embedding-v1:[0-9a-f]{64}$/)
    expect(identifyEmbeddingSpace(null)).toBeNull()
    expect(identifyEmbeddingSpace({ ...original, endpointFingerprint: '' })).toBeNull()
    expect(identifyEmbeddingSpace({ ...original, dimensions: 0 })).toBeNull()
  })
})
