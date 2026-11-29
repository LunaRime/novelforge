import { hasIdentity, hasSourceRevision, isEventSequence, isSourceWithinSnapshot } from './source-identity'
import type { StorySourceRevision, StorySourceSnapshot } from './source-identity'

type MemoryPriority = 'constraint' | 'milestone' | 'detail'

export interface StoryMemoryChapter extends StorySourceRevision {
  storySeq: number
  status: 'accepted' | 'withdrawn'
  /** 仅传入已经核验来源的章节里程碑。普通章节摘要由有效事实提供。 */
  milestone?: { text: string }
}

export interface StoryMemoryVolume {
  id: string
  chapterIds: readonly string[]
  completed: boolean
}

export interface StoryMemoryFact {
  memoryId: string
  versionId: string
  source: StorySourceRevision
  text: string
  priority?: MemoryPriority
  status: 'candidate' | 'active' | 'stale' | 'disputed' | 'superseded' | 'rejected'
  storyFromSeq?: number
  storyToSeq?: number
  revealedAtSeq?: number
}

export interface StoryMemorySummaryEntry {
  text: string
  priority: MemoryPriority
  source: StorySourceRevision
  memoryId?: string
  versionId?: string
}

export interface StoryMemorySummary extends StorySourceSnapshot {
  kind: 'arc' | 'volume' | 'book'
  key: string
  sources: StorySourceRevision[]
  entries: StoryMemorySummaryEntry[]
  /** 有效候选中未纳入摘要的数量，包含重复事实。 */
  omitted: number
}

export interface StoryMemoryHierarchy {
  arcs: StoryMemorySummary[]
  volumes: StoryMemorySummary[]
  book: StoryMemorySummary
}

const CHAPTERS_PER_ARC = 10
const MAX_SUMMARY_ITEMS = 32
const DEFAULT_MAX_CHARS = 4_000
const HARD_MAX_CHARS = 20_000
const PRIORITY: Record<MemoryPriority, number> = { constraint: 0, milestone: 1, detail: 2 }

function compareId(first: string, second: string): number {
  return first < second ? -1 : first > second ? 1 : 0
}

function sourceRef({ projectId, storyBranchId, sourceId, revisionId, contentHash, sourceEventSeq }: StorySourceRevision): StorySourceRevision {
  return { projectId, storyBranchId, sourceId, revisionId, contentHash, sourceEventSeq }
}

function sameRevision(first: StorySourceRevision, second: StorySourceRevision): boolean {
  return first.revisionId === second.revisionId && first.contentHash === second.contentHash
    && first.sourceEventSeq === second.sourceEventSeq
}

function acceptedChapters(scope: StorySourceSnapshot, chapters: readonly StoryMemoryChapter[]): StoryMemoryChapter[] {
  const latest = new Map<string, { chapter: StoryMemoryChapter; conflict?: true }>()
  for (const chapter of chapters) {
    if (!isSourceWithinSnapshot(scope, chapter) || !hasSourceRevision(chapter) || !isEventSequence(chapter.storySeq)) continue
    const previous = latest.get(chapter.sourceId)
    if (!previous || chapter.sourceEventSeq > previous.chapter.sourceEventSeq) latest.set(chapter.sourceId, { chapter })
    else if (chapter.sourceEventSeq === previous.chapter.sourceEventSeq) {
      // 相同事件序号必须对应同一版本，出现冲突时等来源适配器重新对账。
      const known = previous.chapter
      if (!sameRevision(chapter, known) || chapter.storySeq !== known.storySeq || chapter.status !== known.status
        || chapter.milestone?.text !== known.milestone?.text) previous.conflict = true
    }
  }
  return Array.from(latest.values())
    .filter(entry => !entry.conflict && entry.chapter.status === 'accepted')
    .map(entry => entry.chapter)
    .sort((first, second) => first.storySeq - second.storySeq || compareId(first.sourceId, second.sourceId))
}

type RankedEntry = StoryMemorySummaryEntry & { storySeq: number; visibleFrom?: number; visibleThrough?: number }

function summarize(scope: StorySourceSnapshot, kind: StoryMemorySummary['kind'], key: string,
  candidates: readonly RankedEntry[], maxChars: number, chapters?: readonly StoryMemoryChapter[]): StoryMemorySummary {
  const ranked = [...candidates].sort((first, second) => PRIORITY[first.priority] - PRIORITY[second.priority]
    || second.storySeq - first.storySeq || compareId(first.source.sourceId, second.source.sourceId)
    || compareId(first.versionId ?? '', second.versionId ?? '') || compareId(first.text, second.text))
  const entries: StoryMemorySummaryEntry[] = []
  const seenText = new Set<string>()
  let usedChars = 0
  for (const entry of ranked) {
    if (entries.length === MAX_SUMMARY_ITEMS) break
    const length = entry.text.length + Number(entries.length > 0)
    // 摘要预算包含分隔换行，超出预算时保留其他完整事实，避免截断因果或否定约束。
    if (usedChars + length > maxChars || seenText.has(entry.text)) continue
    const { text, priority, source, memoryId, versionId } = entry
    entries.push({ text, priority, source, ...(memoryId && versionId ? { memoryId, versionId } : {}) })
    seenText.add(text)
    usedChars += length
  }

  const sources = chapters?.map(sourceRef) ?? [...new Map(entries.map(entry => [entry.source.sourceId, entry.source])).values()]
  // 调用方可能持有额外的连接凭据，摘要只携带可公开的作用域和水位。
  return { projectId: scope.projectId, storyBranchId: scope.storyBranchId, sourceWatermark: scope.sourceWatermark,
    kind, key, sources, entries, omitted: candidates.length - entries.length }
}

/** 按已采纳来源计划剧情弧、已结束卷和全书状态。摘要只选用当前分支仍有效的条目。 */
export function planStoryMemoryHierarchy(scope: StorySourceSnapshot, chapters: readonly StoryMemoryChapter[],
  volumes: readonly StoryMemoryVolume[], facts: readonly StoryMemoryFact[], maxChars = DEFAULT_MAX_CHARS): StoryMemoryHierarchy {
  const limit = isEventSequence(maxChars) ? Math.min(maxChars, HARD_MAX_CHARS) : DEFAULT_MAX_CHARS
  const current = acceptedChapters(scope, chapters)
  const byId = new Map(current.map((chapter, index) => [chapter.sourceId, { chapter, index }]))
  const perChapter = new Map<string, RankedEntry[]>()

  for (const item of facts) {
    const chapter = byId.get(item.source.sourceId)?.chapter
    if (!chapter || item.status !== 'active' || !hasIdentity(item.text) || !hasIdentity(item.memoryId)
      || !hasIdentity(item.versionId) || !isSourceWithinSnapshot(scope, item.source) || !sameRevision(item.source, chapter)) continue
    const entries = perChapter.get(chapter.sourceId) ?? []
    entries.push({ text: item.text.trim(), priority: item.priority ?? 'detail', source: sourceRef(chapter),
      storySeq: chapter.storySeq, memoryId: item.memoryId, versionId: item.versionId,
      visibleFrom: Math.max(chapter.storySeq, item.storyFromSeq ?? 0, item.revealedAtSeq ?? 0),
      visibleThrough: item.storyToSeq })
    perChapter.set(chapter.sourceId, entries)
  }

  const entriesFor = (members: readonly StoryMemoryChapter[]) => {
    const cutoff = members.at(-1)?.storySeq ?? 0
    return members.flatMap(chapter => {
      // 弧和卷按收尾章定位，后文揭示和已结束的状态不会进入该处的当前局势。
      const entries = (perChapter.get(chapter.sourceId) ?? []).filter(entry => (entry.visibleFrom ?? 0) <= cutoff
        && (entry.visibleThrough === undefined || cutoff < entry.visibleThrough))
      const text = chapter.milestone?.text.trim()
      if (text) entries.push({ text, priority: 'milestone', source: sourceRef(chapter), storySeq: chapter.storySeq })
      return entries
    })
  }

  const arcs: StoryMemorySummary[] = []
  for (let start = 0; start + CHAPTERS_PER_ARC <= current.length; start += CHAPTERS_PER_ARC) {
    const members = current.slice(start, start + CHAPTERS_PER_ARC)
    const index = start / CHAPTERS_PER_ARC + 1
    arcs.push(summarize(scope, 'arc', `arc:${index}`, entriesFor(members), limit, members))
  }

  const completed: StoryMemorySummary[] = []
  for (const volume of volumes) {
    if (!volume.completed || !hasIdentity(volume.id) || !volume.chapterIds.length) continue
    const members = [...new Set(volume.chapterIds)].flatMap(id => {
      const found = byId.get(id)
      return found ? [found] : []
    })
    if (members.length !== volume.chapterIds.length) continue
    const ordered = members.sort((first, second) => first.index - second.index).map(entry => entry.chapter)
    completed.push(summarize(scope, 'volume', `volume:${volume.id}`, entriesFor(ordered), limit, ordered))
  }

  // 全书只留下入选事实和里程碑的来源，避免依赖清单随历史章节无界增长。
  return { arcs, volumes: completed.sort((first, second) => compareId(first.key, second.key)),
    book: summarize(scope, 'book', 'book', entriesFor(current), limit) }
}
