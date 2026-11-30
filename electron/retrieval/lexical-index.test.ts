import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { RetrievalScope } from '../../src/core'
import type { IndexedRetrievalChunk } from './chunks'
import { LexicalIndex } from './lexical-index'

const opened: LexicalIndex[] = []
const dirs: string[] = []
const scope: RetrievalScope = {
  projectId: '作品甲', storyBranchId: '正传', sourceWatermark: 30,
  acceptedThroughSeq: 15, povId: '角色甲', querySpaceId: null,
}

function open(file = ':memory:', readOnly = false) {
  const index = new LexicalIndex(file, 'generation-1', { readOnly })
  opened.push(index)
  return index
}

function chunk(sourceId: string, text: string, options: Partial<IndexedRetrievalChunk> = {}): IndexedRetrievalChunk {
  return {
    projectId: scope.projectId, storyBranchId: scope.storyBranchId, sourceId,
    sourceEventSeq: 2, contentHash: 'sha256:样本', revisionId: sourceId + '-v1',
    chunkId: sourceId + '-块1', kind: 'chapter', title: '', locator: sourceId + '.md',
    authority: 'accepted', storyFromSeq: 3, storySeq: 3, ordinal: 0, offsetStart: 0,
    offsetEnd: text.length, text, ...options,
  }
}

afterEach(() => {
  for (const index of opened.splice(0)) index.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('使用真实中文分词和 BM25，先排除其他范围再取稳定 top-K', () => {
  const index = open()
  const repeated = '秘密 铜镜 铜镜 铜镜 铜镜 铜镜'
  const candidates = [
    chunk('其他项目', repeated, { projectId: '作品乙' }),
    chunk('支线', repeated, { storyBranchId: '支线' }),
    chunk('新来源', repeated, { sourceEventSeq: 31 }),
    chunk('未来正文', repeated, { storyFromSeq: 16, storySeq: 16 }),
    chunk('已失效', repeated, { storyToSeq: 15 }),
    chunk('未揭晓', repeated, { revealedAtSeq: 16 }),
    chunk('异视角', repeated, { povId: '角色乙' }),
    chunk('规划', repeated, { planned: true, storySeq: undefined }),
    chunk('a-首章', '铜镜 封存。'),
    chunk('b-首章', '铜镜 封存。'),
    chunk('近期', '铜镜 封存。', { storySeq: 14 }),
    chunk('设定', '铜镜 封存。', { kind: 'setting', storySeq: undefined, revealedAtSeq: 15 }),
  ]
  for (const item of candidates) index.replaceSource(item, [item])

  expect(index.searchLexical('铜镜', scope, { limit: 2 }).map(hit => hit.sourceId)).toEqual(['a-首章', 'b-首章'])
  expect(index.searchLexical('铜镜', scope, { limit: 20, minimumStorySeq: 10 }).map(hit => hit.sourceId)).toEqual(['设定', '近期'])
  expect(index.searchLexical('铜镜', { ...scope, includePlanned: true }, { limit: 1 })[0].sourceId).toBe('规划')
  expect(index.searchLexical('铜镜', { ...scope, povId: '角色乙' }, { limit: 1 })[0].sourceId).toBe('异视角')
  expect(index.searchLexical('铜镜', { ...scope, sourceWatermark: 1 }, { limit: 20 })).toEqual([])
  expect(index.searchLexical('铜镜', scope, { limit: 0 })).toEqual([])
})

it('对 MATCH 使用字面词，将控制字符、符号和 FTS5 运算符当作普通输入', () => {
  const index = open()
  const literal = chunk('标点', '银钥 Silver ключ。')
  const unrelated = chunk('无关', '古老城墙。')
  index.replaceSource(literal, [literal])
  index.replaceSource(unrelated, [unrelated])
  expect(index.searchLexical('body:("silver" OR NEAR(ключ, 銀鑰))* NOT - ) \u0000', scope, { limit: 40 })
    .map(hit => hit.sourceId)).toEqual(['标点'])
  expect(index.searchLexical('"*:^()?!', scope, { limit: 40 })).toEqual([])
})

it('按同一角色的各个别名或稳定 ID 召回，按作用域消歧并识别单字中文名', () => {
  const index = open()
  index.replaceEntityAliases(scope, [
    { entityId: '角色甲', aliases: ['沉舟', '舟', 'Ren'] },
    { entityId: '角色乙', aliases: ['共名'] },
    { entityId: '角色丙', aliases: ['共名'] },
  ])
  index.replaceEntityAliases({ ...scope, storyBranchId: '支线' }, [{ entityId: '角色乙', aliases: ['沉舟'] }])
  const ally = chunk('盟友', '密信送到。', { entityIds: ['角色甲'], storySeq: 10 })
  const other = chunk('同名', '沉舟收到密信。', { entityIds: ['角色乙'] })
  const future = chunk('未来', '角色甲的真正身份。', { entityIds: ['角色甲'], storyFromSeq: 25, storySeq: 25 })
  const privateAlias = chunk('隐藏别名', '密信另署名。', { entityIds: ['角色甲'], storySeq: 14, povId: '角色乙' })
  index.replaceSource(ally, [ally])
  index.replaceSource(other, [other])
  index.replaceSource(future, [future])
  index.replaceSource(privateAlias, [privateAlias], [{ entityId: '角色甲', alias: '赤狐' }])
  for (const query of ['沉舟', '舟在何处', '怀疑ＲＥＮ失踪']) {
    expect(index.searchEntities(query, [], scope, { limit: 1 }).map(hit => hit.sourceId)).toEqual(['盟友'])
  }
  expect(index.searchEntities('Renee', [], scope, { limit: 1 })).toEqual([])
  expect(index.searchEntities('共名', [], scope, { limit: 10 })).toEqual([])
  expect(index.searchEntities('赤狐', [], scope, { limit: 10 })).toEqual([])
  expect(index.searchEntities('', ['角色乙'], scope, { limit: 1 }).map(hit => hit.sourceId)).toEqual(['同名'])
  expect(index.searchEntities('沉舟', ['角色乙'], scope, { limit: 10 }).map(hit => hit.sourceId)).toEqual(['盟友', '同名'])

  index.replaceEntityAliases(scope, [{ entityId: '角色甲', aliases: ['青鹤'] }])
  expect(index.searchEntities('沉舟', [], scope, { limit: 1 })).toEqual([])
  expect(index.searchEntities('青鹤', [], scope, { limit: 1 }).map(hit => hit.sourceId)).toEqual(['盟友'])
})

it('持久化来源区间及邻段，原子替换和撤回并支持较早的来源水位', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nf-lexical-'))
  dirs.push(dir)
  const file = join(dir, 'lexical.db')
  const index = open(file)
  const first = chunk('故事', '铜镜 🪞。')
  const second = { ...first, chunkId: '故事-块2', ordinal: 1, offsetStart: first.offsetEnd,
    offsetEnd: first.offsetEnd + '银匙。'.length, text: '银匙。' }
  index.replaceSource(first, [first, second])
  const replacement = { ...first, revisionId: '故事-v2', sourceEventSeq: 8, chunkId: '故事-v2-块1', text: '银匙 🗝️。', contentHash: 'new' }
  replacement.offsetEnd = replacement.text.length
  expect(() => index.replaceSource(replacement, [replacement, { ...replacement, ordinal: 1 }])).toThrow()
  expect(index.searchLexical('铜镜', scope, { limit: 40 })[0]).toMatchObject({
    generationId: 'generation-1', offsetEnd: first.text.length, text: first.text,
  })
  index.replaceSource(replacement, [replacement])
  index.replaceSource(first, [first, second])
  expect(index.getChunk(first.chunkId, scope)).toBeUndefined()
  expect(index.searchLexical('铜镜', scope, { limit: 40 })).toEqual([])
  expect(index.getAdjacent(first.chunkId, { ...scope, sourceWatermark: 7 })).toEqual([expect.objectContaining(second)])
  index.withdrawSource({ ...replacement, sourceEventSeq: 10 })
  index.close()

  const reader = open(file, true)
  expect(reader.counts(scope)).toEqual({ sources: 0, chunks: 0 })
  expect(reader.searchLexical('银匙', scope, { limit: 40 })).toEqual([])
  expect(reader.getSourceChunks(first.sourceId, { ...scope, sourceWatermark: 9 })).toEqual([expect.objectContaining(replacement)])
  expect(reader.counts({ ...scope, sourceWatermark: 7 })).toEqual({ sources: 1, chunks: 2 })
})

it('同一个修订撤回后重新采纳，沿用块 ID 并保留各来源水位', () => {
  const index = open()
  const first = chunk('回归', '铜镜未损。')
  const restored = { ...first, sourceEventSeq: 8 }
  index.replaceSource(restored, [restored])
  index.withdrawSource({ ...first, sourceEventSeq: 5 })
  index.replaceSource(first, [first])

  expect(index.getChunk(first.chunkId, scope)?.sourceEventSeq).toBe(8)
  expect(index.getChunk(first.chunkId, { ...scope, sourceWatermark: 6 })).toBeUndefined()
  expect(index.getChunk(first.chunkId, { ...scope, sourceWatermark: 4 })?.sourceEventSeq).toBe(2)
})
