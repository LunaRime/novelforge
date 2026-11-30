/** 先按通道品秩融合。原始分与稳定 ID 只用于并列时排序。 */
export function rrfFuse(
  channels: readonly (readonly { key: string; score: number }[])[],
  k = 60,
): { key: string; score: number }[] {
  const totals = new Map<string, { score: number; raw: number }>()
  for (const channel of channels) {
    const seen = new Set<string>()
    for (const entry of channel) {
      if (seen.has(entry.key)) continue
      seen.add(entry.key)
      const previous = totals.get(entry.key)
      totals.set(entry.key, {
        score: (previous?.score ?? 0) + 1 / (k + seen.size),
        raw: Math.max(previous?.raw ?? -Infinity, entry.score),
      })
    }
  }
  return [...totals.entries()]
    .map(([key, { score, raw }]) => ({ key, score, raw }))
    .sort((a, b) => b.score - a.score || b.raw - a.raw || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ key, score }) => ({ key, score }))
}
