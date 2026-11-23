import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, test, vi } from 'vitest'
import { grantDirectory, registerFSController, revokeGrantedPath } from './fs-controller'

const handlers = vi.hoisted(() => new Map<string, (_event: unknown, ...args: unknown[]) => Promise<unknown>>())
const activeProject = vi.hoisted(() => ({ path: null as string | null }))
vi.mock('electron', () => ({}))
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>()
  return { ...os, default: { ...os, homedir: () => join(os.tmpdir(), 'nf-isolated-home') } }
})
vi.mock('../database', () => ({ getCurrentProjectPath: () => activeProject.path }))
vi.mock('../security/ipc-guard', () => ({
  guardedHandle: (name: string, handler: never) => handlers.set(name, handler),
}))

test('a directory grant allows reading candidate chapters but cannot bypass the file editor for mutations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nf-fs-candidate-'))
  try {
    const chapter = join(root, 'chapters/0001.md')
    await mkdir(join(root, '.novelforge/vela.db'), { recursive: true })
    await mkdir(join(root, 'chapters'))
    await writeFile(chapter, 'original')
    grantDirectory(root)
    registerFSController()
    const call = (name: string, ...args: unknown[]) => handlers.get(name)!(null, ...args)
    expect(await call('fs:read-file', chapter)).toMatchObject({ success: true, content: 'original' })
    expect(await call('fs:write-file', chapter, 'replacement')).toMatchObject({ success: false })
    expect(await call('fs:write-buffer', chapter, new Uint8Array([1]))).toMatchObject({ success: false })
    expect(await call('fs:write-json', join(root, 'novel.json'), {})).toMatchObject({ success: false })
    expect(await call('fs:mkdir', join(root, 'history/new'))).toMatchObject({ success: false })
    expect(await call('fs:delete-file', chapter)).toMatchObject({ success: false })
    expect(await readFile(chapter, 'utf8')).toBe('original')
    expect(await call('fs:write-file', join(root, 'exports/result.md'), 'copy')).toMatchObject({ success: true })
  } finally {
    revokeGrantedPath(root)
    await rm(root, { recursive: true, force: true })
  }
})

test('Agent 工具结果并发落盘后可凭原授权回读，内容校验失败时拒绝继续引用', async () => {
  registerFSController()
  const storeResult = handlers.get('fs:agent-result-write')!
  const readExternal = handlers.get('fs:read-external-file')!
  const content = `完整结果：${randomUUID()}\n保留原始字节 📚`
  const hash = createHash('sha256').update(content).digest('hex')
  const written = await Promise.all([storeResult(null, content), storeResult(null, content)]) as Array<{
    success: boolean; path: string; sourceHash?: string
  }>
  const path = written[0].path
  try {
    expect(written).toEqual(Array.from({ length: 2 }, () => ({ success: true, path, sourceHash: hash })))
    expect(path.endsWith(`${hash}.txt`)).toBe(true)
    expect(await readExternal(null, path)).toMatchObject({ success: true, content })
    expect(await readExternal(null, path, { offset: 0, limit: 4 })).toMatchObject({ success: true, content: content.slice(0, 4) })
    await writeFile(path, '正文已变化', 'utf8')
    expect(await readExternal(null, path)).toMatchObject({ success: false, content: '' })
    expect(await storeResult(null, content)).toMatchObject({ success: false })
  } finally {
    if (path) {
      revokeGrantedPath(path)
      await rm(path, { force: true })
    }
  }
})

test('持久工具引用恢复后只允许来源作品和会话分段回读', async () => {
  const project = await mkdtemp(join(tmpdir(), 'nf-agent-reference-project-'))
  const conversationId = randomUUID()
  activeProject.path = project
  registerFSController()
  const content = `持久结果 ${randomUUID()}\n未截断的正文`
  const write = handlers.get('fs:agent-result-write')!
  const written = await write(null, content, conversationId, project) as {
    success: boolean; path: string; sourceHash: string; reference?: { uri: string; conversationId: string }
  }
  try {
    const uri = `agent-result://${written.sourceHash}`
    expect(written.reference).toEqual({ uri, conversationId })
    expect(await write(null, content, 'another-chat', join(project, 'other-project'))).toMatchObject({ success: false })
    handlers.clear()
    registerFSController()
    const read = handlers.get('fs:agent-result-read')!
    expect(await handlers.get('fs:read-external-file')!(null, written.path)).toMatchObject({ success: false })
    expect(await read(null, `${uri}/../a`, conversationId, { offset: 0, limit: 4 })).toMatchObject({ success: false })
    expect(await read(null, uri, 'another-chat', { offset: 0, limit: 4 })).toMatchObject({ success: false })
    expect(await read(null, uri, conversationId, { offset: 0, limit: 4 })).toMatchObject({ success: true, content: content.slice(0, 4) })
    activeProject.path = join(project, 'other-project')
    expect(await read(null, uri, conversationId, { offset: 0, limit: 4 })).toMatchObject({ success: false })
  } finally {
    if (written.path) {
      const scope = resolve(project)
      const scopeKey = createHash('sha256').update(JSON.stringify([scope, conversationId])).digest('hex')
      await rm(join(dirname(written.path), 'references', scopeKey, `${written.sourceHash}.ref`), { force: true })
      revokeGrantedPath(written.path)
      await rm(written.path, { force: true })
    }
    activeProject.path = null
    await rm(project, { recursive: true, force: true })
  }
})
