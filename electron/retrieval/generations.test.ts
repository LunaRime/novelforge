import { createHash } from 'node:crypto'
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { RetrievalGenerationStore, type RetrievalGenerationBuild } from './generations'

type Delta = { sourceEventSeq: number; text: string }
const testRoots: string[] = []

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'novelforge-retrieval-generation-'))
  testRoots.push(dir)
  const store = new RetrievalGenerationStore(dir)
  const journal = join(dir, 'committed-deltas.json')
  return { dir, store, root: join(dir, 'retrieval-v2'), journal }
}

function gate() {
  let release = () => {}
  const wait = new Promise<void>(resolve => { release = resolve })
  return { release, wait }
}

function builder(deltas: Delta[] = []): RetrievalGenerationBuild<Delta> {
  return {
    sourceWatermark: () => deltas.at(-1)?.sourceEventSeq ?? 0,
    listDeltas: async (after, limit) => deltas.filter(change => change.sourceEventSeq > after).slice(0, limit),
    async build({ directory, sourceWatermark }) {
      const changes = deltas.filter(change => change.sourceEventSeq <= sourceWatermark)
      await writeFile(join(directory, 'lexical.db'), changes.at(-1)?.text ?? '')
    },
    async applyDeltas({ directory }, changes) {
      await writeFile(join(directory, 'lexical.db'), changes.at(-1)!.text)
    },
    async validate({ directory }) {
      const body = await readFile(join(directory, 'lexical.db'), 'utf8')
      return {
        tokenizerVersion: 'tokenizer-1', chunkerVersion: 'chunker-1', spaceIds: [],
        sourceCount: body ? 1 : 0, chunkCount: body ? 1 : 0,
        contentHash: createHash('sha256').update(body).digest('hex'),
      }
    },
  }
}

function activeBody(store: RetrievalGenerationStore) {
  return store.withActive(({ directory }) => readFile(join(directory, 'lexical.db'), 'utf8'))
}

afterEach(async () => {
  // 临时目录来自本测试的 mkdtemp，清理目标只使用该受控路径。
  await Promise.all(testRoots.splice(0).map(dir => rm(dir, { force: true, recursive: true, maxRetries: 3 })))
})

describe('RetrievalGenerationStore', () => {
  it('旧项目的存在探针和查询不会创建投影目录', async () => {
    const { root, store } = await setup()

    expect(store.hasActive()).toBe(false)
    expect(await activeBody(store)).toBeNull()
    await expect(readFile(join(root, 'active.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('暂存构建期间保留旧查询并在发布前追平提交日志', async () => {
    const { dir, store } = await setup()
    const changes = [{ sourceEventSeq: 2, text: '旧正文' }]
    const old = await store.rebuild(builder(changes))
    const next = builder(changes)
    const staging = gate()
    const resume = gate()
    const build = next.build
    next.build = async context => {
      await build(context)
      staging.release()
      await resume.wait
    }
    const publish = store.rebuild(next)
    try {
      await staging.wait
      changes.push({ sourceEventSeq: 7, text: '重建中提交的正文' })

      expect(await activeBody(new RetrievalGenerationStore(dir))).toBe('旧正文')
      await expect(new RetrievalGenerationStore(dir).rebuild(next)).rejects.toThrow(/publish/i)
    } finally {
      resume.release()
    }
    const published = await publish

    expect(published).toMatchObject({ sourceWatermark: 7, status: 'ready' })
    expect(published.generationId).not.toBe(old.generationId)
    expect(await activeBody(new RetrievalGenerationStore(dir))).toBe('重建中提交的正文')
  })

  it('发布后进行中的旧查询仍可读，当前代际失效时可回退上一个有效代际', async () => {
    const { dir, root, store } = await setup()
    const old = await store.rebuild(builder([{ sourceEventSeq: 1, text: '旧稿' }]))
    const reading = gate()
    const resume = gate()
    const leased = store.withActive(async ({ directory, manifest }) => {
      reading.release()
      await resume.wait
      return [manifest.generationId, await readFile(join(directory, 'lexical.db'), 'utf8')]
    })
    try {
      await reading.wait
      const collector = new DatabaseSync(join(root, 'publication.sqlite'), { timeout: 0 })
      try {
        expect(() => collector.exec('BEGIN EXCLUSIVE')).toThrow(/locked/i)
      } finally { collector.close() }
      const current = await store.rebuild(builder([{ sourceEventSeq: 2, text: '新稿' }]))
      expect(await activeBody(store)).toBe('新稿')
      await writeFile(join(root, 'generations', current.generationId, 'manifest.json'), '{"status":"building"}')
      expect(await activeBody(new RetrievalGenerationStore(dir))).toBe('旧稿')
    } finally {
      resume.release()
    }
    await expect(leased).resolves.toEqual([old.generationId, '旧稿'])
  })

  it('租约释放后只保留当前和上一个已发布代际', async () => {
    const { dir, root, store } = await setup()
    const first = await store.rebuild(builder([{ sourceEventSeq: 1, text: '首稿' }]))
    const original = join(root, 'generations', first.generationId, 'lexical.db')
    const reading = gate()
    const resume = gate()
    const leased = store.withActive(async () => {
      reading.release()
      await resume.wait
      return readFile(original, 'utf8')
    })
    try {
      await reading.wait
      const publisher = new RetrievalGenerationStore(dir)
      const second = await publisher.rebuild(builder([{ sourceEventSeq: 2, text: '二稿' }]))
      const third = await publisher.rebuild(builder([{ sourceEventSeq: 3, text: '三稿' }]))
      expect(await readFile(original, 'utf8')).toBe('首稿')
      expect(await readFile(join(root, 'generations', second.generationId, 'lexical.db'), 'utf8')).toBe('二稿')
      expect(await readFile(join(root, 'generations', third.generationId, 'lexical.db'), 'utf8')).toBe('三稿')
    } finally { resume.release() }
    await expect(leased).resolves.toBe('首稿')
    await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect.poll(() => lstat(join(root, 'retired', first.generationId)).then(() => true, error => {
      if (error.code !== 'ENOENT') throw error
      return false
    })).toBe(false)
  })

  it('失败及取消维持已发布的可用代际，重试可消费重新打开的提交日志', async () => {
    const { dir, store, journal } = await setup()
    const deltas = [{ sourceEventSeq: 1, text: '已发布' }]
    await store.rebuild(builder(deltas))
    const failure = builder(deltas)
    failure.validate = async () => { throw new Error('索引校验失败') }
    await expect(store.rebuild(failure)).rejects.toThrow('索引校验失败')

    const controller = new AbortController()
    const cancellation = { ...builder(deltas), signal: controller.signal }
    cancellation.validate = async context => {
      deltas.push({ sourceEventSeq: 4, text: '中断后仍可回放' })
      await writeFile(journal, JSON.stringify(deltas))
      controller.abort()
      return builder(deltas).validate(context)
    }
    await expect(store.rebuild(cancellation)).rejects.toMatchObject({ name: 'AbortError' })
    expect(await activeBody(store)).toBe('已发布')

    const reopened = new RetrievalGenerationStore(dir)
    const recorded: Delta[] = JSON.parse(await readFile(journal, 'utf8'))
    const retry = builder(recorded)
    let initial = true
    retry.sourceWatermark = () => {
      if (!initial) return 4
      initial = false
      return 1
    }
    await expect(reopened.rebuild(retry)).resolves.toMatchObject({ sourceWatermark: 4 })
    expect(await activeBody(reopened)).toBe('中断后仍可回放')
  })

  it('提交日志不完整时保持旧投影', async () => {
    const { store } = await setup()
    await store.rebuild(builder([{ sourceEventSeq: 1, text: '已发布' }]))
    const next = builder([{ sourceEventSeq: 1, text: '已发布' }])
    let watermark = 1
    next.sourceWatermark = () => watermark
    next.build = async context => {
      await builder().build(context)
      watermark = 3
    }

    await expect(store.rebuild(next)).rejects.toThrow(/delta/i)
    expect(await activeBody(store)).toBe('已发布')
  })

  it('暂存校验期间提交的变更也会追平后再切换指针', async () => {
    const { store } = await setup()
    const changes = [{ sourceEventSeq: 4, text: '构建时正文' }]
    const next = builder(changes)
    const validate = next.validate
    next.validate = async context => {
      const facts = await validate(context)
      if (context.sourceWatermark === 4) changes.push({ sourceEventSeq: 6, text: '校验时提交的正文' })
      return facts
    }

    expect(await store.rebuild(next)).toMatchObject({ sourceWatermark: 6 })
    expect(await activeBody(store)).toBe('校验时提交的正文')
  })

  it('拒绝指向项目外的代际目录链接', async () => {
    const { root, store, dir } = await setup()
    const first = await store.rebuild(builder([{ sourceEventSeq: 1, text: '已发布' }]))
    const outside = join(dir, 'outside')
    const projected = join(root, 'generations', first.generationId)
    await mkdir(outside)
    await writeFile(join(outside, 'manifest.json'), JSON.stringify(first))
    // 测试清理目标由临时根和真实发布 ID 组成。
    await rm(projected, { recursive: true })
    await symlink(outside, projected, 'junction')

    expect(store.hasActive()).toBe(false)
    expect(await activeBody(store)).toBeNull()
  })
})
