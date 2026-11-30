import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 1
const DELTA_BATCH_SIZE = 64
const MAX_METADATA_BYTES = 64 * 1024
const GENERATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const SQLITE_SIDECARS = ['-journal', '-wal', '-shm'] as const
const pendingCleanup = new Set<string>()

type GenerationId = string & { readonly generationId: unique symbol }

export interface RetrievalGenerationContext {
  readonly generationId: string
  readonly directory: string
  readonly sourceWatermark: number
  readonly signal?: AbortSignal
}

export interface RetrievalGenerationFacts {
  readonly tokenizerVersion: string
  readonly chunkerVersion: string
  readonly spaceIds: readonly string[]
  readonly sourceCount: number
  readonly chunkCount: number
  readonly contentHash: string
}

export interface RetrievalGenerationManifest extends RetrievalGenerationFacts {
  readonly schemaVersion: typeof SCHEMA_VERSION
  readonly generationId: string
  readonly sourceWatermark: number
  readonly status: 'ready'
}

interface SourceDelta { readonly sourceEventSeq: number }

export interface RetrievalGenerationBuild<T extends SourceDelta> {
  readonly signal?: AbortSignal
  /** 读取持久化提交日志的水位，同时复核当前项目作用域。发布前同步调用。 */
  sourceWatermark(): number
  /** 按提交序严格递增，一次读取限定数量。序号允许因项目或分支不同而出现间隔。 */
  listDeltas(after: number, limit: number): Promise<readonly T[]>
  build(context: RetrievalGenerationContext): void | Promise<void>
  applyDeltas(context: RetrievalGenerationContext, deltas: readonly T[]): void | Promise<void>
  validate(context: RetrievalGenerationContext): RetrievalGenerationFacts | Promise<RetrievalGenerationFacts>
}

interface ActivePointer {
  schemaVersion: typeof SCHEMA_VERSION
  current: GenerationId
  previous: GenerationId | null
}

interface ActiveGeneration {
  readonly directory: string
  readonly manifest: RetrievalGenerationManifest
}

function generationId(value: unknown): value is GenerationId {
  return typeof value === 'string' && value.length === 36 && GENERATION_ID.test(value)
}

function isWatermark(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function metadataName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function generationFacts(value: unknown): value is RetrievalGenerationFacts & Record<string, unknown> {
  return object(value) && metadataName(value.tokenizerVersion) && metadataName(value.chunkerVersion)
    && isWatermark(value.sourceCount) && isWatermark(value.chunkCount)
    && typeof value.contentHash === 'string' && value.contentHash.length === 64 && /^[a-f0-9]+$/.test(value.contentHash)
    && Array.isArray(value.spaceIds) && [...value.spaceIds].every(metadataName)
    && new Set(value.spaceIds).size === value.spaceIds.length
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function lockIsBusy(error: unknown): boolean {
  return (error as { errcode?: number }).errcode === 5
}

function inspect(file: string) {
  return lstatSync(file, { throwIfNoEntry: false })
}

function isDirectory(directory: string): boolean {
  return inspect(directory)?.isDirectory() === true
}

function ensureDirectory(directory: string): void {
  if (!inspect(directory)) {
    try { mkdirSync(directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  if (!isDirectory(directory)) throw new Error('Invalid retrieval generation directory')
}

function assertRegularOrMissing(file: string): void {
  const stat = inspect(file)
  if (stat && !stat.isFile()) throw new Error('Invalid retrieval generation file')
}

function sqliteSidecarsAreRegular(file: string): boolean {
  return SQLITE_SIDECARS.every(suffix => {
    const stat = inspect(`${file}${suffix}`)
    return !stat || stat.isFile()
  })
}

function readMetadata(file: string): unknown {
  const stat = inspect(file)
  if (!stat?.isFile() || stat.size > MAX_METADATA_BYTES) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
    if (error instanceof SyntaxError || isMissing(error)) return null
    throw error
  }
}

function publishMetadata(file: string, value: unknown, beforeRename?: () => boolean): boolean {
  assertRegularOrMissing(file)
  const body = JSON.stringify(value)
  if (Buffer.byteLength(body) > MAX_METADATA_BYTES) throw new Error('Retrieval generation metadata exceeds its size limit')
  const temp = `${file}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx')
  let renamed = false
  try {
    try {
      writeFileSync(fd, body, 'utf8')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (beforeRename && !beforeRename()) return false
    renameSync(temp, file)
    renamed = true
    return true
  } finally {
    if (!renamed) {
      try { unlinkSync(temp) } catch { /* 保留原始的发布结果 */ }
    }
  }
}

function readWatermark(sourceWatermark: () => number): number {
  const watermark = sourceWatermark()
  if (!isWatermark(watermark)) throw new Error('Invalid retrieval source watermark')
  return watermark
}

function deltasThrough<T extends SourceDelta>(deltas: readonly T[], after: number, through: number): T[] {
  if (deltas.length > DELTA_BATCH_SIZE) throw new Error('Oversized retrieval delta batch')
  const applicable: T[] = []
  let prev = after
  for (const delta of deltas) {
    const seq = delta.sourceEventSeq
    if (!isWatermark(seq) || seq <= prev) throw new Error('Invalid retrieval delta sequence')
    if (seq <= through) applicable.push(delta)
    prev = seq
  }
  if (!applicable.length) throw new Error('Missing retrieval deltas at committed watermark')
  return applicable
}

function usableProjection(directory: string): boolean {
  // 索引入口只有固定文件名。具体表、空间和索引内容由构建器核验。
  const lexical = join(directory, 'lexical.db')
  const vector = inspect(join(directory, 'lancedb'))
  return inspect(lexical)?.isFile() === true && sqliteSidecarsAreRegular(lexical) && (!vector || vector.isDirectory())
}

/** 项目目录由主进程授权。代际目录对发布后读者保持不变，查询在回调内打开并关闭索引。 */
export class RetrievalGenerationStore {
  private readonly projectDataDir: string
  private readonly root: string
  private readonly generations: string
  private readonly active: string
  private readonly retired: string

  constructor(projectDataDir: string) {
    if (!isAbsolute(projectDataDir)) throw new Error('Retrieval storage requires an absolute project data directory')
    this.projectDataDir = resolve(projectDataDir)
    this.root = join(this.projectDataDir, 'retrieval-v2')
    this.generations = join(this.root, 'generations')
    this.active = join(this.root, 'active.json')
    this.retired = join(this.root, 'retired')
  }

  hasActive(): boolean {
    return this.readActive() !== null
  }

  /** 查询租约持有共享锁。发布可以并行，回收旧目录须等待排他锁。 */
  async withActive<T>(read: (generation: ActiveGeneration) => T | Promise<T>): Promise<T | null> {
    if (!this.readPointer()) return null
    const lease = this.openPublicationLock(true)
    if (!lease) return null
    try {
      lease.exec('BEGIN')
      // 延迟事务实际读取后才持有共享锁，随后重新读取活动指针。
      lease.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()
      const generation = this.readActive()
      return generation && await read(generation)
    } finally {
      lease.close()
      // 同进程最后一个查询退出时，重试曾被共享锁挡下的回收。
      if (pendingCleanup.has(this.root)) void this.pruneRetired()
    }
  }

  async rebuild<T extends SourceDelta>(options: RetrievalGenerationBuild<T>): Promise<RetrievalGenerationManifest> {
    options.signal?.throwIfAborted()
    ensureDirectory(this.projectDataDir)
    ensureDirectory(this.root)
    ensureDirectory(this.generations)
    assertRegularOrMissing(this.active)

    // SQLite 文件锁跨进程生效，进程退出自动释放。来源日志和读者不会占用此连接。
    const lock = this.openPublicationLock(false)
    let manifest: RetrievalGenerationManifest
    try {
      try { lock.exec('BEGIN IMMEDIATE') } catch (error) {
        if (lockIsBusy(error)) throw new Error('Retrieval publisher is already active', { cause: error })
        throw error
      }
      manifest = await this.stage(options)
    } finally { lock.close() }
    await this.pruneRetired()
    return manifest
  }

  private openPublicationLock(readOnly: false): DatabaseSync
  private openPublicationLock(readOnly: true): DatabaseSync | null
  private openPublicationLock(readOnly: boolean): DatabaseSync | null {
    const file = join(this.root, 'publication.sqlite')
    if (readOnly && !inspect(file)) return null
    assertRegularOrMissing(file)
    if (!sqliteSidecarsAreRegular(file)) throw new Error('Invalid retrieval publication database')
    const db = new DatabaseSync(file, { readOnly, timeout: 0 })
    try {
      // WAL 的排他事务仍允许并行读。回收依赖回滚日志模式的共享／排他互斥。
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('Unexpected retrieval publication lock mode')
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  private async pruneRetired(): Promise<void> {
    try {
      if (!isDirectory(this.projectDataDir) || !isDirectory(this.root)) return
      const lock = this.openPublicationLock(false)
      let detached: GenerationId[] = []
      try {
        lock.exec('BEGIN EXCLUSIVE')
        pendingCleanup.delete(this.root)
        const pointer = this.readPointer()
        if (!pointer) return
        for (const id of this.listGenerationIds(this.generations)) {
          if (id === pointer.current || id === pointer.previous) continue
          const obsolete = this.readGeneration(id)
          if (!obsolete) continue
          ensureDirectory(this.retired)
          const target = join(this.retired, id)
          if (!inspect(target)) renameSync(obsolete.directory, target)
        }
        if (isDirectory(this.retired)) detached = this.listGenerationIds(this.retired)
      } finally { lock.close() }

      // 在排他锁内移出已退休目录。慢速文件清理与新查询并行。
      for (const id of detached) {
        if (!isDirectory(this.projectDataDir) || !isDirectory(this.root) || !isDirectory(this.retired)) break
        const obsolete = this.readGeneration(id, true)
        if (obsolete && dirname(resolve(obsolete.directory)) === this.retired) {
          await rm(obsolete.directory, { recursive: true, force: true, maxRetries: 3 })
        }
      }
    } catch (error) {
      // 其他进程仍持有租约时在下次构建重试。磁盘清理失败不改变已经完成的发布。
      if (lockIsBusy(error)) pendingCleanup.add(this.root)
    }
  }

  private listGenerationIds(parent: string): GenerationId[] {
    return readdirSync(parent, { withFileTypes: true }).flatMap(entry => entry.isDirectory() && generationId(entry.name) ? [entry.name] : [])
  }

  private readPointer(): ActivePointer | null {
    if (!isDirectory(this.projectDataDir) || !isDirectory(this.root) || !isDirectory(this.generations)) return null
    const value = readMetadata(this.active)
    if (!object(value) || value.schemaVersion !== SCHEMA_VERSION || !generationId(value.current)
      || (value.previous !== null && !generationId(value.previous)) || value.current === value.previous) return null
    return { schemaVersion: SCHEMA_VERSION, current: value.current, previous: value.previous }
  }

  private readGeneration(id: GenerationId, retired = false): ActiveGeneration | null {
    // JSON 中的 ID 已校验 UUID 格式再参与路径拼接。
    const directory = join(retired ? this.retired : this.generations, id)
    if (!isDirectory(directory)) return null
    const value = readMetadata(join(directory, 'manifest.json'))
    if (!generationFacts(value) || value.schemaVersion !== SCHEMA_VERSION || value.status !== 'ready'
      || value.generationId !== id || !isWatermark(value.sourceWatermark) || !usableProjection(directory)) return null
    const manifest: RetrievalGenerationManifest = {
      schemaVersion: SCHEMA_VERSION, generationId: id, status: 'ready', sourceWatermark: value.sourceWatermark,
      tokenizerVersion: value.tokenizerVersion, chunkerVersion: value.chunkerVersion, spaceIds: value.spaceIds,
      sourceCount: value.sourceCount, chunkCount: value.chunkCount, contentHash: value.contentHash,
    }
    return { directory, manifest }
  }

  private readActive(): ActiveGeneration | null {
    const pointer = this.readPointer()
    if (!pointer) return null
    return this.readGeneration(pointer.current) ?? (pointer.previous && this.readGeneration(pointer.previous))
  }

  private async stage<T extends SourceDelta>(options: RetrievalGenerationBuild<T>): Promise<RetrievalGenerationManifest> {
    const { signal } = options
    let watermark = readWatermark(() => options.sourceWatermark())
    const previous = this.readActive()?.manifest.generationId ?? null
    const id = randomUUID()
    const directory = join(this.generations, id)
    mkdirSync(directory)
    const manifestFile = join(directory, 'manifest.json')
    const manifestBase = { schemaVersion: SCHEMA_VERSION, generationId: id } as const
    const context = (): RetrievalGenerationContext => ({ ...manifestBase, directory, sourceWatermark: watermark, signal })
    const assertStaging = () => {
      // 异步构建完成后复查本模块管理的路径。项目目录仍需调用方保持已授权。
      if ([this.projectDataDir, this.root, this.generations, directory].some(dir => !isDirectory(dir))) {
        throw new Error('Retrieval generation directory changed during rebuild')
      }
    }

    try {
      publishMetadata(manifestFile, { ...manifestBase, sourceWatermark: watermark, status: 'building' })
      await options.build(context())
      for (;;) {
        signal?.throwIfAborted()
        assertStaging()
        const through = readWatermark(() => options.sourceWatermark())
        if (through < watermark) throw new Error('Retrieval source watermark moved backwards')
        while (watermark < through) {
          const batch = deltasThrough(await options.listDeltas(watermark, DELTA_BATCH_SIZE), watermark, through)
          signal?.throwIfAborted()
          assertStaging()
          const last = batch[batch.length - 1].sourceEventSeq
          await options.applyDeltas({ ...context(), sourceWatermark: last }, batch)
          watermark = last
        }
        signal?.throwIfAborted()
        assertStaging()
        if (!usableProjection(directory)) throw new Error('Invalid retrieval generation projection')
        const facts = await options.validate(context())
        if (!generationFacts(facts)) throw new Error('Invalid retrieval generation manifest')
        const { tokenizerVersion, chunkerVersion, spaceIds, sourceCount, chunkCount, contentHash } = facts
        const manifest: RetrievalGenerationManifest = {
          ...manifestBase, sourceWatermark: watermark, status: 'ready',
          tokenizerVersion, chunkerVersion, spaceIds: [...spaceIds], sourceCount, chunkCount, contentHash,
        }
        signal?.throwIfAborted()
        assertStaging()
        if (!usableProjection(directory)) throw new Error('Invalid retrieval generation projection')
        publishMetadata(manifestFile, manifest)
        // 提交检查与指针替换之间没有异步让步，主进程的来源提交不能插入两者之间。
        const published = publishMetadata(this.active, { schemaVersion: SCHEMA_VERSION, current: id, previous }, () => {
          signal?.throwIfAborted()
          return readWatermark(() => options.sourceWatermark()) === watermark
        })
        if (published) return manifest
      }
    } catch (error) {
      // 失败记录尽力保存，原始异常保留。未发布的代际不能取代活动指针。
      try {
        assertStaging()
        publishMetadata(manifestFile, { ...manifestBase, sourceWatermark: watermark, status: signal?.aborted ? 'cancelled' : 'failed' })
      } catch { /* 保留构建失败原因 */ }
      throw error
    }
  }
}
