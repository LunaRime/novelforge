import { describe, expect, it } from 'vitest'
import { estimateTokensHeuristic } from '../../src/services/agent/token-budget'
import { chunkRetrievalDocument, retrievalContentHash, type RetrievalDocument } from './chunks'

function accepted(text: string): RetrievalDocument {
  return { projectId: 'project', storyBranchId: 'main', sourceId: 'chapter-stable', revisionId: 'rev-7', sourceEventSeq: 17,
    kind: 'chapter', title: '渡口', locator: 'chapter:9', authority: 'accepted', text, contentHash: retrievalContentHash(text),
    storySeq: 9, storyFromSeq: 9 }
}

describe('长篇证据分块', () => {
  it('保留 UTF-16 原文范围与重叠，改标题不改身份，修订后分块身份变化', () => {
    const document = accepted('林岚把水灯交给梁珂。🙂\n\n'.repeat(120))
    const chunks = chunkRetrievalDocument(document)
    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks[0].offsetStart).toBe(0)
    expect(chunks.at(-1)?.offsetEnd).toBe(document.text.length)
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.ordinal).toBe(index)
      expect(chunk.text).toBe(document.text.slice(chunk.offsetStart, chunk.offsetEnd))
      expect(Buffer.from(chunk.text).toString('utf8')).toBe(chunk.text)
      expect(estimateTokensHeuristic(chunk.text)).toBeLessThanOrEqual(600)
      if (index) expect(chunk.offsetStart).toBeLessThanOrEqual(chunks[index - 1].offsetEnd)
    }
    const identities = chunks.map(chunk => chunk.chunkId)
    expect(chunkRetrievalDocument({ ...document, title: '改章名' }).map(chunk => chunk.chunkId)).toEqual(identities)
    expect(chunkRetrievalDocument({ ...document, revisionId: 'rev-8' }).map(chunk => chunk.chunkId)).not.toEqual(identities)
    expect(chunkRetrievalDocument({ ...document, text: `${document.text}未提交结尾` })).toEqual([])
  })

  it('独立处理长字串和起止字符，无分段符时仍有界推进', () => {
    const document = accepted('😀'.repeat(1200) + 'a'.repeat(2100))
    const chunks = chunkRetrievalDocument(document)
    expect(chunks.at(-1)?.offsetEnd).toBe(document.text.length)
    expect(chunks.every(chunk => Buffer.from(chunk.text).toString('utf8') === chunk.text && chunk.text.length <= 1800)).toBe(true)
    expect(new Set(chunks.map(chunk => chunk.offsetStart)).size).toBe(chunks.length)
  })
})
