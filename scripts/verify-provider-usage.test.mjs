import assert from 'node:assert/strict'
import { test } from 'node:test'
import { responseProblem } from './verify-provider-usage.mjs'

test('厂商错误码优先于 HTTP 状态和普通诊断文字', async () => {
  assert.equal(await responseProblem(Response.json({ error: { code: 'insufficient_quota', message: 'Access denied' } }, { status: 403 })), 'quota-or-balance')
  assert.equal(await responseProblem(Response.json({ error: { code: 'model_not_found' } }, { status: 403 })), 'model-unavailable')
  assert.equal(await responseProblem(Response.json({ error: { code: 'invalid_api_key' } }, { status: 403 })), 'authentication-or-access')
  assert.equal(await responseProblem(Response.json({ code: 'AllocationQuota.FreeTierOnly' }, { status: 403 })), 'quota-or-balance')
  assert.equal(await responseProblem(Response.json({ code: 'AccessDenied', message: 'The free tier of the model has been exhausted' }, { status: 403 })), 'quota-or-balance')
  assert.equal(await responseProblem(Response.json({ code: 'AccessDenied' }, { status: 403 })), 'http-forbidden')
  assert.equal(await responseProblem(Response.json({ code: 'Throttling.RateQuota' }, { status: 429 })), 'rate-limit-or-quota')
  assert.equal(await responseProblem(Response.json({}, { status: 403 })), 'http-forbidden')
})
