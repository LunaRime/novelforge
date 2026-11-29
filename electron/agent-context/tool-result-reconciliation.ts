import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import {
  AGENT_RESULT_MAX_CHARS, getAgentResultHash, isAgentResultConversationId,
  isAgentResultReference, isAgentResultSourceHash,
} from '../../src/shared/agent-result-reference'

export interface AgentToolResultScope {
  projectPath: string | null
  conversationId: string
}

type ToolResultFailure = { status: 'invalid-reference' | 'missing' | 'integrity' | 'ownership' | 'unavailable' }

export type ToolResultReconciliation =
  | { status: 'verified'; sourceHash: string; bytes: Buffer }
  | ToolResultFailure

const MAX_RESULT_BYTES = AGENT_RESULT_MAX_CHARS * 3
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** 复用工具写入端的范围键。调用方须从已验证的作品和来源会话构造 scope。 */
export function agentToolResultReceiptPath(directory: string, scope: AgentToolResultScope, sourceHash: string): string | null {
  if (!isAgentResultConversationId(scope.conversationId) || !isAgentResultSourceHash(sourceHash)) return null
  if (scope.projectPath !== null && (typeof scope.projectPath !== 'string' || !isAbsolute(scope.projectPath))) return null
  const projectPath = scope.projectPath === null ? null : resolve(scope.projectPath)
  const scopeHash = sha256(JSON.stringify([projectPath, scope.conversationId]))
  return join(resolve(directory), 'references', scopeHash, `${sourceHash}.ref`)
}

function targetHash(directory: string, scope: AgentToolResultScope, target: unknown): string | ToolResultFailure {
  if (isAgentResultReference(target)) {
    if (target.conversationId !== scope.conversationId) return { status: 'ownership' }
    return getAgentResultHash(target.uri) ?? { status: 'invalid-reference' }
  }
  // 旧记录只接受当前结果库自己的完整哈希路径，随后仍需同一范围的持久回执。
  if (typeof target !== 'string' || !isAbsolute(target) || normalize(target) !== target) return { status: 'invalid-reference' }
  const hash = basename(target, '.txt')
  return isAgentResultSourceHash(hash) && target === join(resolve(directory), `${hash}.txt`)
    ? hash : { status: 'invalid-reference' }
}

function readResult(directory: string, scope: AgentToolResultScope, sourceHash: string): ToolResultReconciliation {
  const receipt = agentToolResultReceiptPath(directory, scope, sourceHash)
  if (!receipt) return { status: 'invalid-reference' }
  try {
    const root = resolve(directory)
    const rootStat = lstatSync(root, { throwIfNoEntry: false })
    if (!rootStat) return { status: 'missing' }
    if (!rootStat.isDirectory()) return { status: 'integrity' }
    // 先核对授权目录的每一级，再读取原文，避免链接替换改变授权范围。
    const receiptDirectory = dirname(receipt)
    for (const folder of [dirname(receiptDirectory), receiptDirectory]) {
      const stat = lstatSync(folder, { throwIfNoEntry: false })
      if (!stat) return { status: 'ownership' }
      if (!stat.isDirectory()) return { status: 'integrity' }
    }
    const permission = lstatSync(receipt, { throwIfNoEntry: false })
    if (!permission) return { status: 'ownership' }
    if (!permission.isFile() || permission.size !== 0) return { status: 'integrity' }

    const sourcePath = join(root, `${sourceHash}.txt`)
    const source = lstatSync(sourcePath, { throwIfNoEntry: false, bigint: true })
    if (!source) return { status: 'missing' }
    if (!source.isFile() || source.size > BigInt(MAX_RESULT_BYTES)) return { status: 'integrity' }
    const descriptor = openSync(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = fstatSync(descriptor, { bigint: true })
      if (!opened.isFile() || opened.ino !== source.ino || opened.dev !== source.dev || opened.size !== source.size) {
        return { status: 'integrity' }
      }
      // 按已验证的长度分配，拒绝短读或增长，避免拿路径重新打开造成竞态。
      const bytes = Buffer.alloc(Number(source.size))
      let read = 0
      while (read < bytes.length) {
        const count = readSync(descriptor, bytes, read, bytes.length - read, null)
        if (count === 0) return { status: 'integrity' }
        read += count
      }
      if (readSync(descriptor, Buffer.alloc(1), 0, 1, null) !== 0 || sha256(bytes) !== sourceHash) {
        return { status: 'integrity' }
      }
      return { status: 'verified', sourceHash, bytes }
    } finally {
      closeSync(descriptor)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { status: 'missing' }
    if (code === 'ELOOP' || code === 'ENOTDIR') return { status: 'integrity' }
    return { status: 'unavailable' }
  }
}

/** 仅向事务提供核验后的结果字节，诊断不携带本机路径。 */
export function reconcileToolResult(directory: string, scope: AgentToolResultScope, target: unknown): ToolResultReconciliation {
  const hash = targetHash(directory, scope, target)
  return typeof hash === 'string' ? readResult(directory, scope, hash) : hash
}

/** 分叉只校验调用方选定的可达引用，同批复用重复哈希的校验结果。 */
export function prepareToolResultInheritance(
  directory: string, scope: AgentToolResultScope, reachableRefs: readonly unknown[],
): ToolResultReconciliation[] {
  const resolved = new Map<string, ToolResultReconciliation>()
  return reachableRefs.map(target => {
    const hash = targetHash(directory, scope, target)
    if (typeof hash !== 'string') return hash
    const existing = resolved.get(hash)
    if (existing) return existing
    const result = readResult(directory, scope, hash)
    resolved.set(hash, result)
    return result
  })
}
