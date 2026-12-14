import type { ArtJob } from './artwork'

export const cloudModel = 'flux-pro-1.1'
export const cloudCredential = 'BFL_API_KEY'
export const creditEstimate = 4
export interface CloudRequest {
  limit: number
  reference?: string
}
export interface CloudReceipt extends CloudRequest {
  estimated: number
  cost?: number
  poll?: string
}

/** 未知结果也预留额度。单图请求共享项目累计上限，暂停或重启不会重置。 */
export function cloudSpend(jobs: ArtJob[]) {
  const tasks = jobs.filter(j => j.template === 'bfl-v1')
  const used = tasks.reduce((n, job) => {
    const cost = job.cloud?.cost ?? job.cloud?.estimated
    return n + (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : creditEstimate)
  }, 0)
  const adopted = tasks.filter(job => job.adopted).length
  return { count: tasks.length, adopted, used, average: adopted ? used / adopted : undefined }
}

export function reserveCloud(jobs: ArtJob[], input: CloudRequest): CloudReceipt {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100000
    || cloudSpend(jobs).used + creditEstimate > input.limit) throw new Error('budget')
  if (input.reference !== undefined && (!/^[a-f0-9]{64}$/.test(input.reference) ||
    !jobs.some(job => job.image === input.reference && job.state === 'saved'))) throw new Error('invalid')
  return { limit: input.limit, reference: input.reference, estimated: creditEstimate }
}
