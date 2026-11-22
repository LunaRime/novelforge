import { createHash } from 'node:crypto'
import type { EmbeddingSpaceId } from '../src/core/retrieval/evidence-scope'

export interface EmbeddingSpaceDescriptor {
  providerAdapter: string
  /** 适配器从规范化来源生成的指纹，不包含明文地址或凭据。 */
  endpointFingerprint: string
  modelId: string
  modelRevisionOrUnknown: string | null
  dimensions: number
  distanceMetric: 'l2' | 'cosine' | 'dot'
  normalizeVersion: string
  documentPrefix: string
  queryPrefix: string
  preprocessingVersion: string
}

/** 缺少描述符的存量向量按未知空间处理。模型版本未知仍作为描述符中的显式值。 */
export function identifyEmbeddingSpace(space: EmbeddingSpaceDescriptor | null): EmbeddingSpaceId | null {
  if (!space || !Number.isSafeInteger(space.dimensions) || space.dimensions < 1) return null
  const { providerAdapter, endpointFingerprint, modelId, modelRevisionOrUnknown, dimensions,
    distanceMetric, normalizeVersion, documentPrefix, queryPrefix, preprocessingVersion } = space
  const required = [providerAdapter, endpointFingerprint, modelId, normalizeVersion, preprocessingVersion]
  if (required.some(field => typeof field !== 'string' || !field.trim()) ||
      (modelRevisionOrUnknown !== null && (typeof modelRevisionOrUnknown !== 'string' || !modelRevisionOrUnknown.trim())) ||
      typeof documentPrefix !== 'string' || typeof queryPrefix !== 'string' ||
      !['l2', 'cosine', 'dot'].includes(distanceMetric)) return null

  // 固定字段次序，保留前缀中的空白。前缀不同会改变实际向量输入。
  const canonical = JSON.stringify([providerAdapter, endpointFingerprint, modelId, modelRevisionOrUnknown,
    dimensions, distanceMetric, normalizeVersion, documentPrefix, queryPrefix, preprocessingVersion])
  return `embedding-v1:${createHash('sha256').update(canonical).digest('hex')}`
}
