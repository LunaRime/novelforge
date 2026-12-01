import { randomUUID } from 'node:crypto'

export type UpdateReadiness = 'ready' | 'dirty' | 'busy'
export interface PreparationTarget {
  id: number
  request: (requestId: string) => void
}
export interface PreparationResponse {
  senderId: number
  requestId: string
  readiness: UpdateReadiness
}

/** 所有窗口都确认可安装才放行；缺席、重复或伪造回复一律不能绕过屏障。 */
export async function awaitWindowReadiness(
  targets: PreparationTarget[],
  subscribe: (accept: (response: PreparationResponse) => void) => () => void,
  timeoutMs = 15_000,
): Promise<UpdateReadiness | 'timeout'> {
  if (targets.length === 0) return 'ready'
  const pending = new Map<number, string>()
  for (const target of targets) pending.set(target.id, randomUUID())
  return new Promise(resolve => {
    let settled = false
    let unsubscribe = () => {}
    const timer: { current?: ReturnType<typeof setTimeout> } = {}
    const finish = (result: UpdateReadiness | 'timeout') => {
      if (settled) return
      settled = true
      if (timer.current) clearTimeout(timer.current)
      unsubscribe()
      resolve(result)
    }
    unsubscribe = subscribe(response => {
      if (pending.get(response.senderId) !== response.requestId) return
      if (response.readiness !== 'ready') {
        finish(response.readiness === 'dirty' ? 'dirty' : 'busy')
        return
      }
      pending.delete(response.senderId)
      if (pending.size === 0) finish('ready')
    })
    timer.current = setTimeout(() => finish('timeout'), timeoutMs)
    for (const target of targets) {
      try { target.request(pending.get(target.id)!) }
      catch { finish('timeout'); break }
    }
  })
}
