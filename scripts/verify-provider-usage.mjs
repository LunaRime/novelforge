#!/usr/bin/env node
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import process from 'node:process'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const protocols = {
  openai: { className: 'OpenAIProvider', host: 'api.openai.com', path: '/v1/chat/completions' },
  anthropic: { className: 'AnthropicProvider', host: 'api.anthropic.com', path: '/v1/messages' },
  gemini: { className: 'GeminiProvider', host: 'generativelanguage.googleapis.com',
    path: model => `/v1beta/models/${model}:streamGenerateContent?alt=sse` },
}
const outputLimit = 128
const messages = [
  { role: 'system', content: '只回复验收通过四个字。' },
  { role: 'user', content: '合成流式输入 🙂' },
]

async function loadAdapters() {
  const source = [
    ...Object.entries(protocols).map(([protocol, { className }]) =>
      `export { ${className} } from './electron/llm/${protocol}-provider'`),
    "export { providerTextInput } from './src/shared/llm-text-input'",
    "export { buildOpenAIUrl } from './electron/llm/url-utils'",
    "export { logger } from './electron/utils/logger'",
  ].join('\n')
  const { outputFiles: [bundle] } = await build({
    stdin: { contents: source, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
    bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
  })
  const module = { exports: {} }
  compileFunction(bundle.text, ['require', 'module', 'exports'])(createRequire(import.meta.url), module, module.exports)
  // 生产日志可能带有厂商错误片段。验收只记录计量和 HTTP 状态，不读写用户配置或日志。
  const { logger, ...adapters } = module.exports
  for (const level of ['debug', 'info', 'warn', 'error']) logger[level] = () => {}
  return adapters
}

function framesFor(protocol, input) {
  if (protocol === 'openai') return [
    { choices: [{ delta: { content: '验收通过' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: input, completion_tokens: 5, total_tokens: input + 5,
      prompt_tokens_details: { cached_tokens: 12 } } },
    '[DONE]',
  ]
  if (protocol === 'anthropic') return [
    { type: 'message_start', message: { usage: { input_tokens: input - 20,
      cache_creation_input_tokens: 8, cache_read_input_tokens: 12 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '验收通过' } },
    { type: 'message_delta', usage: { input_tokens: null, cache_creation_input_tokens: null,
      cache_read_input_tokens: null, output_tokens: 5 } },
    { type: 'message_stop' },
  ]
  return [
    { candidates: [{ content: { parts: [{ text: '验收通过' }] } }], usageMetadata: { promptTokenCount: input, cachedContentTokenCount: 12 } },
    { usageMetadata: { candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: input + 5 } },
  ]
}

async function startFixture(envelopes) {
  const server = createServer(async (request, response) => {
    try {
      const protocol = request.url.split('/')[1]
      const envelope = envelopes[protocol]
      assert(envelope)
      let raw = ''
      request.setEncoding('utf8')
      for await (const chunk of request) raw += chunk
      const body = JSON.parse(raw)
      for (const [key, value] of Object.entries(envelope)) assert.deepEqual(body[key], value)
      assert.equal(protocol === 'gemini' ? body.generationConfig.maxOutputTokens : body.max_tokens, outputLimit)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const frame of framesFor(protocol, Buffer.byteLength(JSON.stringify(envelope)) + 10)) {
        response.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
        await setImmediate()
      }
      response.end()
    } catch {
      if (!response.headersSent) response.writeHead(400)
      response.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

const input = process.argv.slice(2)
const gateway = input[0] === '--gateway'
const remote = input[0] === '--remote' || gateway
const selection = input[1] ?? (gateway ? 'openai' : 'all')
const protocolsToCheck = selection === 'all' ? Object.keys(protocols) : [selection]
const positive = value => Number.isSafeInteger(value) && value > 0
const nonnegative = value => Number.isSafeInteger(value) && value >= 0
const usageIsValid = usage => positive(usage?.promptTokens) && positive(usage?.completionTokens)
  && positive(usage?.totalTokens) && usage.totalTokens >= usage.promptTokens + usage.completionTokens
  && (usage.cachedTokens === undefined || (nonnegative(usage.cachedTokens) && usage.cachedTokens <= usage.promptTokens))
const counters = usage => ({ input: usage.promptTokens, cachedInput: usage.cachedTokens,
  output: usage.completionTokens, total: usage.totalTokens })

function gatewayAddress() {
  try {
    const url = new URL(process.env.NF_P1_GATEWAY_BASE_URL)
    // 禁止 URL 携带凭据与查询参数，密钥只放在适配器的鉴权头中。
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href
  } catch { /* 未设置或格式无效。 */ }
}

function classifyMachineError(envelope) {
  const error = envelope?.error ?? envelope
  const values = [error?.code, error?.type, error?.status,
    ...(Array.isArray(error?.details) ? error.details.map(detail => detail?.reason) : [])]
  const codes = values.filter(value => typeof value === 'string')
    .map(value => value.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/[-. ]+/g, '_').toLowerCase())
  if (codes.some(code => /insufficient_quota|quota_(exceeded|exhausted|insufficient)|allocation_quota_free_tier_only|insufficient_balance|balance_(insufficient|not_enough)|arrear|billing_(not_active|hard_limit)/.test(code))) return 'quota-or-balance'
  if (codes.some(code => /model_(not_found|not_exist|unavailable|not_supported)|unsupported_model/.test(code))) return 'model-unavailable'
  if (codes.some(code => /rate_(limit|quota)|resource_exhausted|throttling_(allocation_quota|burst_rate|concurrency)/.test(code))) return 'rate-limit-or-quota'
  if (codes.some(code => /invalid_api_key|unauthenticated|authentication/.test(code))) return 'authentication-or-access'
}

export async function responseProblem(response) {
  if (response.ok) return undefined
  if (response.headers.get('content-type')?.includes('text/html')) return 'html-intermediary-error'
  // 错误码可能跨多个传输分片。仅读取有界诊断，报告只输出固定类别。
  const reader = response.clone().body?.getReader()
  let diagnostic = ''
  if (reader) {
    const decoder = new TextDecoder()
    let remaining = 16384
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read()
        if (done) break
        diagnostic += decoder.decode(value.subarray(0, remaining), { stream: true })
        remaining -= value.byteLength
      }
      diagnostic += decoder.decode()
    } finally { void reader.cancel().catch(() => {}) }
  }
  try {
    const classified = classifyMachineError(JSON.parse(diagnostic))
    if (classified) return classified
  } catch { /* 部分网关返回纯文字错误。 */ }
  if (/insufficient.quota|arrear|insufficient.balance|(?:free tier|free (?:allocated )?quota).{0,60}(?:exhausted|exceeded)|余额不足|额度不足|额度.{0,6}用尽/i.test(diagnostic)) return 'quota-or-balance'
  if (/enable_thinking|thinking_budget/i.test(diagnostic)) return 'thinking-option'
  if (/stream_options|include_usage/i.test(diagnostic)) return 'stream-usage-option'
  if (/max_completion_tokens|max_tokens/i.test(diagnostic)) return 'output-limit-option'
  if (/unsupported.model|model.not.found|model.not.exist|not.support.*model|模型.{0,8}(不可用|不存在|不支持)/i.test(diagnostic)) return 'model-unavailable'
  if (/ip.allow|invalid.api.key|authentication/i.test(diagnostic)) return 'authentication-or-access'
  if (response.status === 401) return 'authentication-or-access'
  if (response.status === 403) return 'http-forbidden'
  if (response.status === 429) return 'rate-limit-or-quota'
  if (response.status >= 500) return 'upstream-or-service-error'
  if (response.status === 404) return 'endpoint-not-found'
  if (response.status === 400) return 'unclassified-bad-request'
  return 'unclassified-http-error'
}

async function verify() {
  if ((!remote && input.length) || input.length > 2 || (gateway && !['openai', 'anthropic'].includes(selection))
    || protocolsToCheck.some(protocol => !Object.hasOwn(protocols, protocol))) {
    console.error('用法：node scripts/verify-provider-usage.mjs [--remote [all|openai|anthropic|gemini] | --gateway [openai|anthropic]]')
    return 2
  }
  const gatewayUrl = gateway ? gatewayAddress() : undefined
  if (gateway && !gatewayUrl) {
    console.error('需要设置 NF_P1_GATEWAY_BASE_URL 为测试网关的 HTTPS 基础地址。')
    return 2
  }
  const config = protocolsToCheck.map(protocol => {
    const prefix = `NF_P1_${gateway ? 'GATEWAY' : protocol.toUpperCase()}`
    const key = remote ? process.env[`${prefix}_API_KEY`]?.trim() : 'loopback-fixture'
    const model = remote ? process.env[`${prefix}_MODEL`]?.trim() : 'p1-usage-fixture'
    if (!key || !model || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(model) || model === key) {
      console.error(`需要为 ${protocol} 设置专用环境变量 ${prefix}_API_KEY 和 ${prefix}_MODEL。`)
      return null
    }
    return { protocol, key, model }
  })
  if (config.includes(null)) return 2

  const adapters = await loadAdapters()
  const envelopes = Object.fromEntries(protocolsToCheck.map(protocol => [protocol, adapters.providerTextInput(protocol, messages)]))
  const fixture = remote ? null : await startFixture(envelopes)
  const nativeFetch = globalThis.fetch
  const results = []
  try {
    for (const { protocol, key, model } of config) {
      const { className, host, path } = protocols[protocol]
      const baseUrl = gatewayUrl ?? (remote ? `https://${host}` : `http://127.0.0.1:${fixture.address().port}/${protocol}`)
      // Anthropic 兼容端点的基础地址可以带 /v1，出站时只拼接一次版本段。
      const root = gateway && protocol === 'anthropic' ? baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '') : baseUrl
      const destination = gateway && protocol === 'openai'
        ? adapters.buildOpenAIUrl(baseUrl, 'chat')
        : root + (typeof path === 'function' ? path(model) : path)
      let requests = 0
      let status
      let problem
      let transport
      let maySend = true
      // 每个验收阶段最多放行一次，拒绝自动重试和重定向。
      globalThis.fetch = async (url, options) => {
        if (!maySend || String(url) !== destination || options?.method !== 'POST') throw new Error('验收出站被拦截')
        maySend = false
        requests++
        const response = await nativeFetch(url, { ...options, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(25000) })
        status = response.status
        transport = response.headers.get('content-type')?.includes('text/event-stream') ? 'SSE' : undefined
        problem = await responseProblem(response).catch(() => 'unclassified-http-error')
        return response
      }
      const bytes = Buffer.byteLength(JSON.stringify(envelopes[protocol]))
      const profile = { id: protocol, protocol, provider: 'custom', modelName: model, apiKey: key, baseUrl,
        maxTokens: outputLimit, contextWindow: 8192, maxInputTokens: remote ? undefined : bytes, purposes: ['generation'] }
      const adapter = new adapters[className]()
      const options = { temperature: 0.2, maxTokens: outputLimit }
      let content = ''
      let usage
      let failed = false
      await adapter.generateStream(profile, messages, { ...options, signal: AbortSignal.timeout(25000),
        onChunk() {}, onDone(fullText, measured) { content = fullText; usage = measured },
        onError() { failed = true },
      })
      const passed = !failed && content.trim().length > 0 && usageIsValid(usage)
      const result = { protocol, ...(remote ? { model } : {}), requests, status, transport, problem, passed }
      if (passed) Object.assign(result, counters(usage))
      else if (gateway && protocol === 'openai' && !failed && status === 200 && !usage) {
        // 兼容网关可能省略 SSE 用量，只在这种情况下补一次非流式请求。
        maySend = true
        status = undefined
        problem = undefined
        const fallback = await adapter.generate(profile, messages, options)
        const measured = fallback.success && usageIsValid(fallback.usage)
        result.requests = requests
        result.nonStreaming = { status, problem, passed: measured, ...(measured ? counters(fallback.usage) : {}) }
      }
      if (passed && !remote) {
        const blocked = await adapter.generate(profile, messages, options)
        result.nextRequest = blocked.code
        result.passed = requests === 1 && blocked.code === 'context_budget_exceeded'
          && usage.promptTokens === bytes + 10 && usage.cachedTokens === 12 && usage.completionTokens === 5
      }
      results.push(result)
    }
  } finally {
    globalThis.fetch = nativeFetch
    if (fixture) {
      const closed = once(fixture, 'close')
      fixture.close()
      await closed
    }
  }
  console.log(JSON.stringify({ mode: gateway ? 'gateway' : remote ? 'remote' : 'loopback', node: process.versions.node,
    electron: process.versions.electron, results }, null, 2))
  return results.every(result => result.passed && result.requests === 1) ? 0 : 1
}

if (import.meta.main) {
  try {
    process.exitCode = await verify()
  } catch {
    console.error('厂商用量验收未完成。')
    process.exitCode = 1
  }
}
