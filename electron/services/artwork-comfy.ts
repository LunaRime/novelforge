import type { ArtJob } from '../../src/shared/artwork'

const nodes = ['CheckpointLoaderSimple', 'CLIPTextEncode', 'EmptyLatentImage', 'KSampler', 'VAEDecode', 'SaveImage']
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/
export const imageLimit = 10 * 1024 * 1024

/** 仅访问本机标准端口，禁止把项目中的地址或返回的文件名当作 URL。 */
async function request(path: string, body?: object) {
  const response = await fetch('http://127.0.0.1:8188' + path, {
    redirect: 'error', signal: AbortSignal.timeout(10000), method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body),
  })
  if (!response.ok || !response.body) throw new Error('local')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > imageLimit) throw new Error('local')
      chunks.push(Buffer.from(part.value))
    }
  } finally { await reader.cancel() }
  return Buffer.concat(chunks)
}

async function json(path: string, body?: object) {
  return JSON.parse((await request(path, body)).toString('utf8'))
}

export async function models() {
  const info = await json('/object_info')
  if (nodes.some(name => !Object.hasOwn(info, name))) throw new Error('model')
  const choices = info.CheckpointLoaderSimple.input?.required?.ckpt_name?.[0]
  if (!Array.isArray(choices)) throw new Error('model')
  return choices.filter((v): v is string => typeof v === 'string' && !!v && v.length <= 256
    && !v.split(/[\\/]/).includes('..') && !/^[\\/]|:/.test(v)).slice(0, 500)
}

/** 固定单图模板，模型仅接收作者预览的描述，不发送锚点上下文。 */
export async function submit(job: ArtJob) {
  const node = (class_type: string, inputs: object) => ({ class_type, inputs })
  const prompt = {
    1: node(nodes[0], { ckpt_name: job.model }),
    2: node(nodes[1], { text: job.prompt, clip: ['1', 1] }),
    3: node(nodes[1], { text: '', clip: ['1', 1] }),
    4: node(nodes[2], { width: job.width, height: job.height, batch_size: 1 }),
    5: node(nodes[3], { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
      seed: job.seed, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1 }),
    6: node(nodes[4], { samples: ['5', 0], vae: ['1', 2] }),
    7: node(nodes[5], { images: ['6', 0], filename_prefix: 'nf_' + job.id }),
  }
  const result = await json('/prompt', { prompt, client_id: job.id })
  if (typeof result.prompt_id !== 'string' || !idPattern.test(result.prompt_id)) throw new Error('local')
  return result.prompt_id as string
}

export async function fetchImage(job: ArtJob, fetching: () => void) {
  const id = job.remote
  if (!id || !idPattern.test(id)) throw new Error('invalid')
  const history = await json('/history/' + id)
  if (!Object.hasOwn(history, id)) return
  const item = history[id]
  if (item.status?.status_str === 'error') throw new Error('failed')
  const output = item.outputs?.['7']?.images?.[0]
  if (!output && !item.status?.completed) return
  if (output?.type !== 'output' || output.subfolder !== '' || typeof output.filename !== 'string'
    || !output.filename.startsWith('nf_' + job.id + '_') || !/^[a-zA-Z0-9_-]{1,180}\.png$/.test(output.filename)) throw new Error('failed')
  fetching()
  return request('/view?' + new URLSearchParams({ filename: output.filename, type: 'output' }))
}
