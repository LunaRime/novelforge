import { it, expect, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResolvedModelProfile } from './provider.interface'

vi.mock('../utils/logger', () => ({ logger: { warn: vi.fn() } }))

it('主进程重启后仍按原端点凭据执行已核验限制', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nf-request-limits-'))
  try {
    const endpoint = { protocol: 'openai' as const, baseUrl: 'https://retained.example.test/v1/', apiKey: 'test-only-key' }
    const model = { ...endpoint, modelName: 'small' }
    vi.resetModules()
    const first = await import('./request-budget')
    first.configureModelListingLimits(directory)
    vi.resetModules()
    const second = await import('./request-budget')
    second.configureModelListingLimits(directory)
    await first.rememberModelListing(endpoint, [{ id: model.modelName, maxInputTokens: 2048 }])
    await second.rememberModelListing(endpoint, [{ id: model.modelName, maxTokens: 512 }, { id: 'other', contextWindow: 8192 }])
    const salt = readFileSync(join(directory, 'credential-salt'))
    expect(salt).toHaveLength(32)
    const limits = readdirSync(directory).filter(file => file.endsWith('.json'))
    expect(limits.map(file => readFileSync(join(directory, file), 'utf8')).sort()).toEqual(['2048', '512', '8192'])
    expect(limits.every(file => /^[0-9a-f]{64}-[0-9a-f]{64}\.(contextWindow|maxInputTokens|maxOutputTokens)\.json$/u.test(file))).toBe(true)

    // 用新模块实例模拟重启，随后验证实际服务商发送入口也会读取落盘限制。
    vi.resetModules()
    const reopened = await import('./request-budget')
    reopened.configureModelListingLimits(directory)
    expect(await reopened.modelListingLimits({ ...model, baseUrl: endpoint.baseUrl.slice(0, -1) }, () => endpoint.apiKey))
      .toMatchObject({ maxInputTokens: 2048, maxOutputTokens: 512 })
    expect(await reopened.modelListingLimits(model, () => 'replacement-key')).toBeUndefined()
    await expect(reopened.serializeBudgetedTextRequest({ ...model, contextWindow: 8192 } as ResolvedModelProfile,
      { maxTokens: 128 }, { messages: [{ role: 'user', content: 'a'.repeat(3000) }] }, maxTokens => ({ max_tokens: maxTokens }),
    )).rejects.toMatchObject({ code: 'context_budget_exceeded' })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
