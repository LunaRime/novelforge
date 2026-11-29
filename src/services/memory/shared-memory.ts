/** 机器锚点三语共用，供压缩摘要提取待处理的经验候选。 */
const FACTS_ANCHOR = '[可复用事实]'

/** 读取锚点后的事实列表；候选随压缩提交交给归档或账本。 */
export function parseSharedFacts(summaryText: string): string[] {
  const lines = summaryText.split('\n')
  const anchor = lines.findIndex(line => line.includes(FACTS_ANCHOR))
  if (anchor < 0) return []
  const facts: string[] = []
  for (const line of lines.slice(anchor + 1)) {
    const match = line.match(/^\s*[-*]\s+(.+)$/)
    if (match) facts.push(match[1].trim())
  }
  return facts
}
