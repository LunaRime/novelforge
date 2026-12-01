import { describe, expect, it } from 'vitest'
import { awaitWindowReadiness, type PreparationResponse } from './prepare-update'

describe('多窗口安装屏障', () => {
  it('两扇窗口都确认后允许安装', async () => {
    let accept: (response: PreparationResponse) => void = () => {}
    const requests = new Map<number, string>()
    const ready = awaitWindowReadiness([1, 2].map(id => ({ id, request: token => {
      requests.set(id, token)
    } })), callback => { accept = callback; return () => {} }, 100)
    accept({ senderId: 1, requestId: requests.get(1)!, readiness: 'ready' })
    accept({ senderId: 2, requestId: requests.get(2)!, readiness: 'ready' })
    await expect(ready).resolves.toBe('ready')
  })

  it('所有窗口回复且令牌匹配后才放行', async () => {
    let accept: (response: PreparationResponse) => void = () => {}
    const requests = new Map<number, string>()
    const ready = awaitWindowReadiness([1, 2].map(id => ({ id, request: (token: string) => {
      requests.set(id, token)
    } })), callback => { accept = callback; return () => {} }, 100)
    accept({ senderId: 2, requestId: requests.get(1)!, readiness: 'ready' })
    accept({ senderId: 1, requestId: requests.get(1)!, readiness: 'ready' })
    accept({ senderId: 2, requestId: requests.get(2)!, readiness: 'busy' })
    await expect(ready).resolves.toBe('busy')
  })

  it('任一窗口有未保存内容时拒绝安装', async () => {
    let accept: (response: PreparationResponse) => void = () => {}
    let token = ''
    const result = awaitWindowReadiness([{ id: 5, request: value => { token = value } }],
      callback => { accept = callback; return () => {} }, 100)
    accept({ senderId: 5, requestId: token, readiness: 'dirty' })
    await expect(result).resolves.toBe('dirty')
  })

  it('窗口不应答时超时并阻止安装', async () => {
    const result = await awaitWindowReadiness([{ id: 1, request: () => {} }], () => () => {}, 1)
    expect(result).toBe('timeout')
  })
})
