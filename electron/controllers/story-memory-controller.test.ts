import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { registerStoryMemoryController } from './story-memory-controller'

const { handlers, capturePilotProject, captureSqliteMemorySource, captureFileMemorySource, generate } = vi.hoisted(() => ({
  handlers: new Map<string, (event: { sender: { id: number } }, ...args: unknown[]) => unknown>(),
  capturePilotProject: vi.fn(), captureSqliteMemorySource: vi.fn(), captureFileMemorySource: vi.fn(), generate: vi.fn(),
}))
vi.mock('../security/ipc-guard', () => ({ guardedHandle: (name: string, handle: never) => handlers.set(name, handle) }))
vi.mock('../agent-context/pilot-project', () => ({ capturePilotProject }))
vi.mock('../services/memory-source-sqlite', () => ({ captureSqliteMemorySource }))
vi.mock('../services/memory-source-file', () => ({ captureFileMemorySource }))
vi.mock('./llm-controller', () => ({ generateStoryMemoryText: generate }))

it('默认关闭仍可读取状态，且 SQLite 与文件项目都不初始化来源库', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-story-memory-disabled-'))
  try {
    const scope = vi.fn()
    capturePilotProject.mockReturnValue({ root, db: { open: true, memory: false } })
    captureFileMemorySource.mockImplementation((_senderId, token) => token === 'active-file-token' ? { projectPath: root, scope } : null)
    registerStoryMemoryController()
    const read = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: { id: 42 } }, ...args)
    expect(await read('memory-v2:status')).toMatchObject({ enabled: false })
    expect(await read('memory-v2:sync')).toBe(false)
    expect(await read('memory-v2:run', undefined, 'provider')).toEqual({ status: 'disabled' })
    expect(await read('memory-v2:status', 'active-file-token')).toMatchObject({ enabled: false })
    expect(await read('memory-v2:status', 'other-token')).toBeNull()
    expect(await read('memory-v2:context', 4, undefined, 'file-characters')).toBeNull()
    expect(await read('memory-v2:context', 4, 'other-token', 'file-characters')).toBeNull()
    expect(await read('memory-v2:context', 4, 'active-file-token', 'file-characters')).toBeNull()
    expect(scope).not.toHaveBeenCalled()
    expect(captureSqliteMemorySource).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
