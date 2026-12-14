import { consumers, dictionary, languages, search } from './i18n-index.mjs'

const args = process.argv.slice(2)
const query = args.filter(s => !['--json', '--stats', '--'].includes(s)).join(' ').trim()
const stats = args.includes('--stats')
if (!query && !stats) {
  console.error('pnpm i18n:find "暂无章节数据" [--json]  |  pnpm i18n:find --stats')
  process.exitCode = 1
} else {
  const start = performance.now()
  const rows = search(dictionary(), query)
  const parsed = performance.now()
  const files = rows.length ? consumers(rows) : 0
  if (stats) {
    // 直接从声明位置归纳前缀，跨分片的前缀允许出现多次。
    const shards = new Map()
    for (const row of rows) {
      const file = row.at.split(':')[0]
      if (!shards.has(file)) shards.set(file, new Set())
      shards.get(file).add(row.key.split('.')[0])
    }
    console.log(JSON.stringify({
      files, keys: rows.length, prefixes: new Set(rows.map(r => r.key.split('.')[0])).size,
      coverage: Object.fromEntries(languages.map(lang => [lang, rows.filter(r => r.values[lang]?.trim()).length])),
      calls: rows.reduce((sum, r) => sum + r.calls.length, 0),
      dictionaryMs: Math.round(parsed - start), totalMs: Math.round(performance.now() - start),
      shards: Object.fromEntries([...shards].map(([file, prefixes]) => [file, [...prefixes].sort()])),
    }, null, 2))
  } else if (args.includes('--json')) console.log(JSON.stringify(rows, null, 2))
  else {
    if (!rows.length) console.log('未找到匹配词条')
    for (const row of rows) {
      console.log(row.key, row.at)
      for (const lang of languages) console.log(' ', lang, row.values[lang] ?? '—')
      for (const at of row.calls) console.log('  t()', at)
      for (const at of row.candidates) console.log('  同文待确认', at)
      if (!row.calls.length) console.log('  未发现直接字面量调用，删除前请核对动态键、别名和兼容入口。')
    }
  }
}
