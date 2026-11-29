import { decodeArchivedMessageEvents } from './archive-events'
/**
 * 分卷存储 —— 被压缩对话的原文（B 档第二轮）
 *
 * 为什么不内联在会话 JSON：
 * - 原文会让 archive 无界增长（长对话可达数十 MB），而清理逻辑此前还有 bug（只清下标 0）
 * - 会话 JSON 只留引用，展开消息和重生成摘要时按需读原文。
 *
 * 文件：`<NOVELFORGE_HOME>/agent-archive/<convId>.originals.json`（与会话 JSON 同目录、不同后缀）。
 * 形状：`{ version: 1, batches: { [batchNumber]: AgentMessage[] } }`。
 * 展示层遇到不可读分卷时返回空结果，写入前则要求文件可读或已确认不存在。
 */
import { ipc } from '../ipc-client'
import type { AgentMessage } from '../../shared/agent-conversation'
import { computePrefixFingerprint } from '../../shared/agent-record-fingerprint'
import { t } from '../../shared/locale'

interface OriginalsFile {
  version: 1
  batches: Record<string, AgentMessage[]>
}

function decodeOriginals(content: string | null): OriginalsFile | null {
  if (content === null) return { version: 1, batches: {} }
  const parsed = JSON.parse(content) as Partial<OriginalsFile>
  if (parsed?.version !== 1 || !parsed.batches ||
      typeof parsed.batches !== 'object' || Array.isArray(parsed.batches)) return null
  return { version: 1, batches: parsed.batches }
}

/** 在已知账本水位的分卷上计算变更，交由主进程与会话视图同时提交。 */
export function updateLedgerOriginals(
  content: string | null, remove: number[], added?: { batch: number; messages: AgentMessage[] },
): { content: string | null } | null {
  try {
    const file = decodeOriginals(content)
    if (!file) return null
    for (const batch of remove) delete file.batches[String(batch)]
    if (added) file.batches[String(added.batch)] = added.messages
    return { content: Object.keys(file.batches).length ? JSON.stringify(file) : null }
  } catch {
    return null
  }
}

/** 只有主进程明确回报文件不存在时，才允许从空分卷开始写入。 */
async function readAll(convId: string): Promise<OriginalsFile | null> {
  try {
    const res = await ipc.invoke('fs:agent-archive-original-read', convId)
    if (res?.success !== true || res.content === undefined) return null
    return decodeOriginals(res.content)
  } catch {
    return null
  }
}

const pendingMutations = new Map<string, Promise<unknown>>()

/** 在当前渲染进程中按会话串行修改整份 JSON，防止后一次写入覆盖前一次的更新。 */
async function mutateOriginals<T>(convId: string, action: () => Promise<T>): Promise<T> {
  const pending = pendingMutations.get(convId)
  const mutation = pending ? pending.then(action, action) : action()
  pendingMutations.set(convId, mutation)
  try {
    return await mutation
  } finally {
    if (pendingMutations.get(convId) === mutation) pendingMutations.delete(convId)
  }
}

/** 同批次写入可重试，只有收到主进程成功回执才确认原文已保存。 */
export async function writeBatchOriginal(
  convId: string,
  batch: number,
  messages: AgentMessage[],
): Promise<boolean> {
  return mutateOriginals(convId, async () => {
    const file = await readAll(convId)
    if (!file) return false
    file.batches[String(batch)] = messages
    const res = await ipc.invoke('fs:agent-archive-original-write', convId, JSON.stringify(file))
    return res?.success === true
  })
}

/**
 * 把分卷整体复制到另一个会话 id（fork / duplicate 用）。
 * ⚠️ 派生会话的原文按会话 id 寻址 —— 不复制的话展开必然 ENOENT（评审 I12）。
 */
export async function copyAllOriginals(fromConvId: string, toConvId: string): Promise<void> {
  const file = await readAll(fromConvId)
  if (!file || Object.keys(file.batches).length === 0) return
  await mutateOriginals(toConvId, async () => {
    await ipc.invoke('fs:agent-archive-original-write', toConvId, JSON.stringify(file))
  })
}

async function readStoredBatch(convId: string, batch: number): Promise<AgentMessage[] | null> {
  const file = await readAll(convId)
  const entry = file?.batches[String(batch)]
  return Array.isArray(entry) ? entry : null
}

function decodeBatchMessages(entry: AgentMessage[]): AgentMessage[] {
  return entry.filter(message => !!message && typeof message === 'object' && typeof message.content === 'string')
    .map(decodeArchivedMessageEvents)
}

/** 读取某批次供展示和重放的消息（不存在或为空时返回 null）。 */
export async function readBatchOriginal(convId: string, batch: number): Promise<AgentMessage[] | null> {
  const entry = await readStoredBatch(convId, batch)
  if (!entry) return null
  const messages = decodeBatchMessages(entry)
  return messages.length ? messages : null
}

/** 重生成对原始分卷取指纹，模型输入仍使用兼容解码后的消息。 */
export async function readBatchOriginalForSummary(convId: string, batch: number) {
  const entry = await readStoredBatch(convId, batch)
  if (!entry) return null
  const originalHash = computePrefixFingerprint(JSON.stringify(entry))
  const messages = decodeBatchMessages(entry)
  return messages.length ? { messages, originalHash } : null
}

/** 批量读取恢复所需的原文，在显示层解码前按存盘的消息内容校验。 */
export async function readOriginalsForRestore(
  convId: string,
  batches: Array<{ batch: number; original: AgentMessage[]; originalCount?: number; recoverable?: boolean }>,
  validate: (batch: number, messages: AgentMessage[]) => boolean,
): Promise<Map<number, AgentMessage[]> | null> {
  const file = batches.some(batch => !batch.original.length) ? await readAll(convId) : null
  const originals = new Map<number, AgentMessage[]>()
  for (const batch of batches) {
    const messages = batch.original.length ? batch.original : file?.batches[String(batch.batch)]
    if ((!batch.original.length && batch.recoverable === false) || !Array.isArray(messages) || !messages.length
      || (batch.originalCount !== undefined && messages.length !== batch.originalCount)
      || messages.some(message => !message || typeof message.id !== 'string' || typeof message.content !== 'string')
      || !validate(batch.batch, messages)) return null
    originals.set(batch.batch, messages.map(decodeArchivedMessageEvents))
  }
  return originals
}

/** 删除会话的全部分卷（会话删除时级联调用） */
export async function deleteAllOriginals(convId: string): Promise<void> {
  await mutateOriginals(convId, async () => {
    await ipc.invoke('fs:agent-archive-original-delete', convId)
  })
}

/** 一次读写移除指定批次，保留其余原文。 */
export async function deleteBatchOriginals(convId: string, batches: number[]): Promise<void> {
  await mutateOriginals(convId, async () => {
    const file = await readAll(convId)
    if (!file) throw new Error(t('ccr.originalReadFailed'))
    let changed = false
    for (const batch of batches) {
      if (String(batch) in file.batches) {
        delete file.batches[String(batch)]
        changed = true
      }
    }
    if (!changed) return
    const res = await ipc.invoke('fs:agent-archive-original-write', convId, JSON.stringify(file))
    if (res?.success !== true) throw new Error(t('ccr.originalWriteFailed'))
  })
}

/** 沿用批量删除的串行读写路径，避免与同会话的分卷更新交错。 */
export async function deleteBatchOriginal(convId: string, batch: number): Promise<void> {
  await deleteBatchOriginals(convId, [batch])
}

/** 统计分卷体量（批次数 + 字节数），供「原文可用性」展示与诊断 */
export async function countOriginals(convId: string): Promise<{ batches: number; bytes: number }> {
  const file = await readAll(convId)
  if (!file) return { batches: 0, bytes: JSON.stringify({ version: 1, batches: {} }).length }
  return { batches: Object.keys(file.batches).length, bytes: JSON.stringify(file).length }
}
