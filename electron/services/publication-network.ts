import { resolve4 } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIPv4 } from 'node:net'
import type { SiteIssue } from '../../src/shared/publication-sites'
import { parseSite, resolveSite } from './publication-feed'

const blocked = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(prefix, bits)

export function publicAddress(ip: string) {
  return isIPv4(ip) && !blocked.check(ip)
}

export class SiteFailure extends Error {
  constructor(readonly issue: SiteIssue, readonly until = 0) { super(issue) }
}

export function retryTime(value: string | undefined, now: number) {
  const parsed = value && /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value ?? '')
  return Number.isFinite(parsed) && parsed > now ? Math.min(parsed, 8640000000000000) : now + 60_000
}

type Validators = { etag?: string; modified?: string }
const waits = new Map<string, number>()
const active = new Set<string>()

/** 全应用按主机共享在途请求和冷却时间。暂停检查不能通过手动刷新绕过服务端限频。 */
export async function atSite<T>(host: string, read: () => Promise<T>) {
  const until = waits.get(host) ?? 0
  if (active.has(host) || until > Date.now()) throw new SiteFailure('limited', Math.max(until, Date.now() + 3000))
  active.add(host)
  try { return await read() }
  catch (error) {
    if (error instanceof SiteFailure && error.until) waits.set(host, error.until)
    throw error
  } finally {
    active.delete(host)
    waits.set(host, Math.max(Date.now() + 3000, waits.get(host) ?? 0))
    for (const [key, time] of waits) if (time <= Date.now()) waits.delete(key)
  }
}

function validator(value?: string) {
  return value && /^[\x20-\x7e]{1,512}$/.test(value) ? value : undefined
}

/** 只连接已校验的公网 IPv4，TLS 及 Host 保留原域名。不跟随重定向，不带 Cookie。仅自有站显式验证时使用会话认证。 */
export type SitePost = { beforeSend: () => void | Promise<void> } & (
  { json: string; media?: never } | { media: Buffer; format: 'png' | 'jpeg'; json?: never }
)

async function request(url: URL, saved: Validators, authorization?: string, post?: SitePost) {
  if (isIPv4(url.hostname) || url.hostname.endsWith('.') || url.hostname.endsWith('.local')) throw new SiteFailure('invalid')
  const signal = AbortSignal.timeout(15000)
  const ips = await Promise.race([resolve4(url.hostname), new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new SiteFailure('network')), { once: true }))])
  if (!ips.length || !ips.every(publicAddress)) throw new SiteFailure('invalid')
  const headers: Record<string, string> = { Host: url.hostname, Accept: 'application/atom+xml, application/json, application/xml', 'Accept-Encoding': 'identity' }
  if (authorization) headers.Authorization = authorization
  const tag = validator(saved.etag)
  const date = validator(saved.modified)
  if (tag) headers['If-None-Match'] = tag
  if (date) headers['If-Modified-Since'] = date
  await post?.beforeSend()
  return new Promise<{ text: string; validators: Validators; pages: number } | null>((resolve, reject) => {
    if (post) {
      if (post.media) {
        headers['Content-Type'] = post.format === 'jpeg' ? 'image/jpeg' : 'image/png'
        headers['Content-Disposition'] = post.format === 'jpeg' ? 'attachment; filename="cover.jpg"' : 'attachment; filename="cover.png"'
      } else headers['Content-Type'] = 'application/json; charset=utf-8'
      headers['Content-Length'] = String(Buffer.byteLength(post.media ?? post.json))
    }
    const req = httpsRequest({ method: post ? 'POST' : 'GET', hostname: ips[0], servername: url.hostname, path: url.pathname + url.search, agent: false, signal, headers }, res => {
      const status = res.statusCode
      res.on('error', reject)
      if (status === 304 && (tag || date)) { res.destroy(); resolve(null); return }
      if ((status !== 200 && !(post && status === 201)) || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
        res.destroy()
        if (status === 429 || status === 503) reject(new SiteFailure('limited', retryTime(res.headers['retry-after'], Date.now())))
        else reject(new SiteFailure(status === 401 || status === 403 ? 'permission' : 'network'))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 2 * 1024 * 1024) { res.destroy(); reject(new SiteFailure('invalid')); return }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), pages: Number(res.headers['x-wp-totalpages'] ?? 0), validators: {
        etag: validator(res.headers.etag), modified: validator(res.headers['last-modified']),
      } }))
    })
    req.on('error', reject)
    req.end(post?.media ?? post?.json)
  })
}

/** 投稿只允许已授权站点的文章和媒体接口。请求间隔在主进程等待，服务端要求长时间退避时把水位交回任务。 */
export async function readSource(url: URL, auth?: { origin: string; header: string }, post?: SitePost) {
  if (post && (!auth || (post.media ? url.pathname !== '/wp-json/wp/v2/media' || post.media.length > 10 * 1024 * 1024
    : !/^\/wp-json\/wp\/v2\/posts(?:\/[1-9]\d*)?$/.test(url.pathname)))) throw new SiteFailure('invalid')
  if (url.protocol !== 'https:' || url.username || url.password || url.port || (auth && auth.origin !== url.origin)) {
    throw new SiteFailure('invalid')
  }
  const wait = (waits.get(url.hostname) ?? 0) - Date.now()
  if (wait > 0 && wait <= 3000) await new Promise(resolve => setTimeout(resolve, wait + 10))
  const result = await atSite(url.hostname, () => request(url, {}, auth?.header, post))
  if (!result) throw new SiteFailure('network')
  return result
}

export async function readSite(address: string, saved: Validators = {}) {
  let site
  try { site = resolveSite(address) } catch { throw new SiteFailure('invalid') }
  const response = await atSite(site.endpoint.hostname, () => request(site.endpoint, saved))
  if (!response) return null
  try { return { snapshot: parseSite(response.text, site), validators: response.validators } }
  catch { throw new SiteFailure('invalid') }
}
