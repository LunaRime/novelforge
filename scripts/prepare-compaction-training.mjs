import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// 只导出仓库内的合成样例。真实聊天必须先由作者逐项授权并走独立脱敏流程。
await mkdir(resolve('logs/tmp'), { recursive: true })
const bundledFixture = resolve('logs/tmp/compaction-corpus.mjs')
await build({ entryPoints: ['tests/fixtures/ai-longform/corpus.ts'], bundle: true, platform: 'node', format: 'esm', outfile: bundledFixture })
const { makeCompactionCorpus } = await import(pathToFileURL(bundledFixture).href)
const cases = makeCompactionCorpus()
const splitOf = id => {
  const bucket = createHash('sha256').update(id).digest().readUInt32BE(0) % 100
  return bucket < 60 ? 'train' : bucket < 70 ? 'validation' : 'holdout'
}
const rows = cases.map(item => ({
  id: item.id,
  groupId: item.id,
  split: splitOf(item.id),
  prompt: `请将以下会话压缩为一句话，准确保留章节、人物与约束。\n${item.history.join('\n')}`,
  target: item.goodSummary,
  required: item.required,
  forbidden: item.forbidden,
  category: item.category,
}))
const output = resolve('logs/tmp/compaction-training-v1.jsonl')
await writeFile(output, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'w' })
const counts = Object.fromEntries(['train', 'validation', 'holdout'].map(split => [split, rows.filter(row => row.split === split).length]))
console.log(JSON.stringify({ output, count: rows.length, counts, sha256: createHash('sha256').update(rows.map(row => JSON.stringify(row)).join('\n') + '\n').digest('hex') }))
