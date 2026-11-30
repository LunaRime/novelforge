import { installRendererAgentPorts } from '../agent-adapters/renderer-agent-ports'
// @vitest-environment jsdom
/**
 * rag-context-provider 注入链测试（P2-3）——此前只有 kb 层的 FTS 豁免断言，
 * 这是上下文链上测试最薄的一段。五条纯函数用例：
 * 旧知识库查询保留相似度与截断行为，写稿只接收有来源定位的证据包。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockInvoke = vi.hoisted(() => vi.fn())
vi.mock('../ipc-client', () => ({ ipc: { invoke: mockInvoke } }))

import { retrieveContextForQuery, DEFAULT_RAG_CONFIG } from './rag-context-provider'
import { estimateTokens } from './token-budget'

const chunk = (text: string, score: number, source?: 'vector' | 'fts', fileName = 'f.md') =>
  ({ text, score, fileName, source })

beforeEach(() => {
  mockInvoke.mockReset()
})

describe('RAG 注入链（P2-3）', () => {
  it('相似度阈值：低于 0.6 的 vector 结果被丢弃，达标的保留', async () => {
    mockInvoke.mockResolvedValue([
      chunk('低分片段', 0.59),
      chunk('达标片段', 0.6),
    ])
    const res = await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG)
    expect(res?.chunks.map(c => c.text)).toEqual(['达标片段'])
    expect(res?.formattedContext).not.toContain('低分片段')
  })

  it('FTS 豁免：来源为 fts 的低分结果不被阈值过滤（否则无 Embedding 时 RAG 静默失效）', async () => {
    mockInvoke.mockResolvedValue([chunk('精确命中', 0.5, 'fts')])
    const res = await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG)
    expect(res?.chunks).toHaveLength(1)
    expect(res?.formattedContext).toContain('精确命中')
  })

  it('续写只读取目标章之前的已核验证据，局部与全局并用', async () => {
    mockInvoke.mockResolvedValue({ hits: [{ text: '前文', title: '渡口', sourceId: 'chapter-1', fusionScore: 0.03 }], context: '已核验前文', tokenCount: 18 })
    const result = await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG, 20)
    expect(result?.formattedContext).toBe('已核验前文')
    expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('retrieval-v2:query', { query: 'q', purpose: 'continue',
      acceptedThroughSeq: 19, mode: 'both', localChapters: 10, semantic: true, maxHits: DEFAULT_RAG_CONFIG.maxChunks, maxEvidenceTokens: 800 })

    mockInvoke.mockClear()
    expect(await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG, 1)).toBeNull()
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it('旧索引缺少稳定定位时保留独立知识库查询入口，写稿不回退到无引用文本', async () => {
    mockInvoke.mockResolvedValueOnce(null)
    expect(await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG, 20)).toBeNull()
    expect(mockInvoke).toHaveBeenCalledTimes(1)
  })

  it('800 token 总预算：超预算的 chunk 截断、预算耗尽后 break；无章号时走 kb:search', async () => {
    mockInvoke.mockResolvedValue([
      chunk('甲'.repeat(500), 0.9),   // 启发式 ≈750 / tiktoken 500 —— 两种口径下都进
      chunk('乙'.repeat(500), 0.9),
      chunk('丙'.repeat(500), 0.9),
    ])
    const res = await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG)
    expect(mockInvoke).toHaveBeenCalledWith('kb:search', 'q', DEFAULT_RAG_CONFIG.maxChunks)
    expect(res!.formattedContext).toContain('[1]')
    expect(res!.formattedContext).toContain('[2]')
    expect(res!.formattedContext).not.toContain('[3]')   // 预算耗尽 → break，不再注入
    // 总预算不越界（允许「…」一个字符的近似溢出——截断比例按字符算）
    expect(res!.tokenCount).toBeLessThanOrEqual(DEFAULT_RAG_CONFIG.maxTokens + estimateTokens('…'))
    expect(res!.chunks).toHaveLength(3)                  // chunks 是过滤结果，不是截断结果
  })

  it('句子边界：截断点前移到最近句读，不把半句给模型', async () => {
    const text = '甲'.repeat(400) + '。' + '乙'.repeat(400)
    mockInvoke.mockResolvedValue([chunk(text, 0.9)])
    const res = await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG)
    expect(res!.formattedContext).toContain('。…')       // 截在句读处，而非「乙」串中间
    expect(res!.formattedContext).not.toContain('乙')
  })

  it('无结果 / 检索异常 → 一律 null（不阻断主流程）', async () => {
    mockInvoke.mockResolvedValue([])
    expect(await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG)).toBeNull()
    mockInvoke.mockRejectedValue(new Error('kb down'))
    expect(await retrieveContextForQuery('q', DEFAULT_RAG_CONFIG)).toBeNull()
  })
})

installRendererAgentPorts()
