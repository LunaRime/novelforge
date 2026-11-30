import { describe, expect, it } from 'vitest'
import { buildDraftReview, verifyWritingFinalization } from './writing-review'

const target = { projectId: 'book', branchId: 'main', chapterId: 'chapter-7', draftId: '41', revision: 'rev1' }
const source = 'A'.repeat(4400) + ' 他把银钥交给了生前未见过的人。 ' + 'B'.repeat(4800)
const expected = '他把银钥交给了生前未见过的人。'
const stamp = async (text: string) => {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(data), n => n.toString(16).padStart(2, '0')).join('')
}
const base = {
  target, content: source, modelId: 'review-model', evidenceHash: 'source-1', fingerprint: stamp,
  isCurrent: () => true, reviewId: 'report-1',
}
const respond = (text: string) => JSON.stringify({ checked: true, findings: text.includes(expected)
  ? [{ category: 'continuity', severity: 'blocking', quote: expected, description: '核对知情时点' }]
  : [] })

describe('写作审查准入', () => {
  it('完整核对中段、正文坐标和历史证据', async () => {
    const evidence = [{ chunkId: 'ref-12', sourceId: 'chapter-1', revisionId: 'r2', contentHash: await stamp('银钥原文'),
      locator: 'chapter:1', title: '第一章', offsetStart: 0, offsetEnd: 4, text: '银钥原文' }]
    const report = await buildDraftReview({ ...base, evidence, inspect: async segment => {
      const response = JSON.parse(respond(segment.text))
      return JSON.stringify({ checked: true, findings: response.findings.map((finding: Record<string, unknown>) => ({ ...finding, evidenceId: 'ref-12' })) })
    } })
    expect(report.status).toBe('needs-author')
    expect(report.ranges[0].start).toBe(0)
    expect(report.ranges.at(-1)?.end).toBe(source.length)
    expect(report.findings).toHaveLength(1)
    expect(report.findings[0]).toMatchObject({ start: source.indexOf(expected), quote: expected, evidenceId: 'ref-12' })
    expect(report.evidence).toEqual(evidence)
    expect(report.usedEvidenceManifestHash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('解析失败留下未覆盖区间，不能把空白响应当通过', async () => {
    const report = await buildDraftReview({ ...base, inspect: async segment => segment.text.includes(expected) ? 'invalid' : respond('') })
    expect(report.status).toBe('incomplete')
    expect(report.failures.length).toBeGreaterThan(0)
  })


  it('切换审稿模型后保留已完成的分段，当前报告不能用于定稿', async () => {
    let selected = 'review-model'
    let calls = 0
    const report = await buildDraftReview({ ...base, isCurrent: () => selected === base.modelId,
      inspect: async () => {
        calls++
        if (calls === 2) selected = 'other-model'
        return respond('')
      },
    })
    expect(report.modelId).toBe(base.modelId)
    expect(report.status).toBe('incomplete')
    expect(report.ranges).toHaveLength(1)
    expect(calls).toBe(2)
  })
  it('伪造证据引用的分段保持未覆盖', async () => {
    const report = await buildDraftReview({ ...base, inspect: async segment => respond(segment.text).replace(
      '"category":"continuity"', '"category":"continuity","evidenceId":"unknown-source"',
    ) })
    expect(report.status).toBe('incomplete')
    expect(report.failures).toHaveLength(1)
    expect(report.findings).toEqual([])
  })

  it('旧版本、撤销授权和无授权均不能提交，核准的版本可以', async () => {
    const report = await buildDraftReview({ ...base, inspect: async () => respond('') })
    const authorization = { id: 'authorization', mode: 'author' as const, target, reportId: report.id,
      revoked: false, contentHash: report.contentHash, evidenceHash: report.evidenceHash }
    const input = { target, contentHash: report.contentHash, evidenceHash: report.evidenceHash, contentLength: source.length, report, authorization }
    expect(verifyWritingFinalization(input)).toBe(true)
    expect(verifyWritingFinalization({ ...input, target: { ...target, revision: 'rev2' } })).toBe(false)
    expect(verifyWritingFinalization({ ...input, authorization: { ...authorization, revoked: true } })).toBe(false)
    expect(verifyWritingFinalization({ ...input, authorization: undefined })).toBe(false)
  })
})
