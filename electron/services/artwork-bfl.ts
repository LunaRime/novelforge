import { resolve4 } from 'node:dns/promises'
import { request } from 'node:https'
import type { ArtJob } from '../../src/shared/artwork'
import { cloudModel } from '../../src/shared/artwork-cloud'
import { publicAddress } from './publication-network'
import { imageLimit } from './artwork-comfy'

const endpoint = new URL('https://api.bfl.ai/v1/' + cloudModel)

function checked(raw: string) {
  if (typeof raw !== 'string' || raw.length > 8192) throw new Error('cloud')
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) throw new Error('cloud')
  return url
}

/** 项目文件可被外部修改，每次携带密钥前重验供应商、接口和任务编号。 */
export function pollEndpoint(raw: string, id: string) {
  const url = checked(raw)
  if (!/^api(?:[.-][a-z0-9]{1,32}){0,4}\.bfl\.ai$/.test(url.hostname) || url.pathname !== '/v1/get_result'
    || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)
    || url.searchParams.get('id') !== id || url.searchParams.size !== 1) throw new Error('cloud')
  return url
}

export function sampleEndpoint(raw: string) {
  const url = checked(raw)
  if (!url.hostname.endsWith('.bfl.ai') && !/^(?:delivery|bfl)[a-z0-9]*\.blob\.core\.windows\.net$/.test(url.hostname)) throw new Error('cloud')
  return url
}

/** 仅连接解析并校验过的公网地址。成品下载绝不携带 API 密钥或跟随跳转。 */
async function transfer(url: URL, key?: string, body?: string) {
  const signal = AbortSignal.timeout(18000)
  const addresses = await Promise.race([resolve4(url.hostname), new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new Error('cloud')), { once: true }))])
  if (!addresses.length || !addresses.every(publicAddress)) throw new Error('cloud')
  const headers: Record<string, string> = { Host: url.hostname, 'Accept-Encoding': 'identity' }
  if (key) headers['x-key'] = key
  if (body) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(Buffer.byteLength(body))
  }
  return new Promise<Buffer>((resolve, reject) => {
    const req = request({ hostname: addresses[0], servername: url.hostname, agent: false, signal, headers,
      method: body ? 'POST' : 'GET', path: url.pathname + url.search }, res => {
      res.on('error', () => reject(new Error('cloud')))
      if (res.statusCode !== 200 && res.statusCode !== 202) {
        reject(new Error(!key && [401, 403, 404, 410].includes(res.statusCode ?? 0) ? 'expired' : 'cloud'))
        res.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > (key ? 2_000_000 : imageLimit)) { reject(new Error('cloud')); res.destroy(); return }
        chunks.push(chunk)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('error', () => reject(new Error('cloud')))
    req.end(body)
  })
}

export async function submitCloud(job: ArtJob, key: string, reference?: Buffer) {
  if (!key || !job.cloud) throw new Error('credential')
  const body = JSON.stringify({ prompt: job.prompt, width: 512, height: 768, seed: job.seed,
    output_format: 'png', image_prompt: reference?.toString('base64') })
  const result = JSON.parse((await transfer(endpoint, key, body)).toString('utf8'))
  const poll = pollEndpoint(result.polling_url, result.id).href
  const cost = Number.isFinite(result.cost) && result.cost >= 0 ? Number(result.cost) : undefined
  return { remote: String(result.id), cloud: { ...job.cloud, poll, cost } }
}

export async function fetchCloud(job: ArtJob, key: string, fetching: () => void) {
  if (!key || !job.remote || !job.cloud?.poll) throw new Error('credential')
  const url = pollEndpoint(job.cloud.poll, job.remote)
  const data = JSON.parse((await transfer(url, key)).toString('utf8'))
  if (data.id !== job.remote) throw new Error('cloud')
  if (data.status === 'Pending' || data.status === 'Processing') return
  if (data.status === 'Request Moderated' || data.status === 'Content Moderated' || data.status === 'Error') throw new Error('failed')
  if (data.status !== 'Ready') throw new Error('cloud')
  const sample = sampleEndpoint(data.result?.sample)
  fetching()
  return transfer(sample)
}
