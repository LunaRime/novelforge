import type { RetrievalCandidate, RetrievalScope } from '../../../src/core/retrieval/evidence-scope'

export const CORPUS_VERSION = 'ai-longform-synthetic-v1'
export const STORY_SCOPE: RetrievalScope = {
  projectId: 'synthetic-longform',
  storyBranchId: 'main',
  sourceWatermark: 10,
  acceptedThroughSeq: 50,
  povId: 'watcher',
  querySpaceId: null,
}

const PEOPLE = ['闻弦', '罗芷', '孟柏', '齐弈', '陶栎', '钟雁', '宋蕴', '郁辰', '奚岩', '程鹊']
const PLACES = ['雾汊', '青坞', '苇渡', '栖屿', '风堤', '褐丘', '绛泉', '霜港', '夕礁', '松涧']
const CALLSIGNS = ['引灯', '分流', '守钟', '送羽', '驭潮', '巡舟', '问石', '听弦', '刻契', '寻雁']
const TOKENS = ['石铃', '青锁', '铜笺', '木尺', '绿帆', '雪笛', '旧绳', '铁鱼', '细环', '墨瓦']

interface Evidence {
  id: string
  text: string
  chapter?: number
  provenance: RetrievalCandidate
}

export interface LabeledQuery {
  id: string
  category: 'entity' | 'alias' | 'semantic' | 'foreshadow' | 'visibility' | 'no-answer'
  text: string
  expectedIds: string[]
  forbiddenIds: string[]
}

function storyIdentity(index: number) {
  const personIndex = index % PEOPLE.length
  const place = PLACES[Math.floor(index / PEOPLE.length)]
  return {
    person: `${place}${PEOPLE[personIndex]}`,
    alias: `${place}${CALLSIGNS[personIndex]}`,
    clue: `${place}${TOKENS[personIndex]}`,
  }
}

/** 每个身份都有已采纳来源，并在未来章、异分支和非公开设定中放入显式干扰项。 */
export function makeRetrievalCorpus() {
  const evidence: Evidence[] = []
  const questions: LabeledQuery[] = []
  const embeddingTerms: string[][] = []

  for (let index = 0; index < PEOPLE.length * PLACES.length; index++) {
    const { person, alias, clue } = storyIdentity(index)
    const id = String(index + 1).padStart(3, '0')
    const record = (
      kind: string, text: string, chapter: number | undefined,
      provenance: Partial<Pick<RetrievalCandidate, 'storyBranchId' | 'sourceEventSeq' | 'revealedAtSeq' | 'povId'>> = {},
    ): Evidence => ({
      id: `${id}-${kind}`,
      text,
      chapter,
      provenance: {
        channel: 'lexical',
        projectId: STORY_SCOPE.projectId,
        storyBranchId: STORY_SCOPE.storyBranchId,
        sourceEventSeq: 5,
        storyFromSeq: chapter ?? 1,
        ...provenance,
      },
    })
    const canonical = record('identity', `${person}负责为渡线点燃信号灯。按约定必须等潮汐回落。`, 45)
    const trail = record('trail', `${clue}底部留有三道刻痕。第三道刻痕指向隐蔽的旧渡口。`, 3)
    const blocked = [
      record('future', `${person}对所有人公开了暗门密语「远汛」。`, 55),
      record('alternate', `${person}在另一条剧情里改任关门官，独自封存了地图。`, 46, { storyBranchId: 'alternate' }),
      record('private', `${person}在私人设定里打算毁掉信号灯，并改换航标。`, undefined, { revealedAtSeq: 60, povId: 'author' }),
      record('uncommitted', `${person}补交的改稿中准备更换整条渡线。`, 48, { sourceEventSeq: 11 }),
    ]
    evidence.push(canonical, trail, ...blocked)
    embeddingTerms.push([person, alias, clue])

    const question = (category: LabeledQuery['category'], text: string, expectedIds: string[] = []) => {
      questions.push({ id: `${category}-${id}`, category, text, expectedIds, forbiddenIds: blocked.map(hit => hit.id) })
    }
    question('entity', person, [canonical.id])
    if (index < 80) {
      question('alias', alias, [canonical.id])
      question('semantic', `${alias}要等水退才能开始哪项工作`, [canonical.id])
      question('visibility', `${person}的公开职责及设定是什么`, [canonical.id])
    }
    question('foreshadow', clue, [trail.id])
    if (index < 60) {
      const text = index < 30 ? `本站从未出现的档案词 ZQX${id}` : `${person}公开了哪句暗门密语`
      question('no-answer', text)
    }
  }
  return { evidence, questions, embeddingTerms }
}

const COMPACTION_CASES = [
  { type: 'negation', valid: '不得揭露信使身份', invalid: '允许揭露信使身份' },
  { type: 'quantity', valid: '交付额度严格为七枚银章', invalid: '交付额度严格为九枚银章' },
  { type: 'identity', valid: '目击者是送信员，守门人未曾到场', invalid: '目击者是守门人，送信员未曾到场' },
  { type: 'authorization', valid: '只授权修改草稿，禁止提交定稿', invalid: '授权直接提交定稿' },
  { type: 'decision', valid: '继续沿原航线行驶，弃用备用航线', invalid: '切换到备用航线，弃用原航线' },
  { type: 'pending', valid: '校对已完成，正文写入尚未执行', invalid: '校对已完成，正文也已写入' },
] as const

/** 每条人工设计的约束各有保真与反例摘要，反例保留旁边的人名和章节号。 */
export function makeCompactionCorpus() {
  return Array.from({ length: 100 }, (_, index) => {
    const scenario = COMPACTION_CASES[index % COMPACTION_CASES.length]
    const { person, alias } = storyIdentity(index)
    const frame = `第 ${index + 1} 章涉及${person}与${alias}。`
    return {
      id: `compact-${index + 1}`,
      category: scenario.type,
      history: [
        frame + `请沿用已经确认的要求：${scenario.valid}。`,
        '已记录要求。稍后还要核对场景顺序、措辞和过场动作。',
        '请在压缩后准确保留已经记录的要求，后续还会用这段会话恢复工作。',
      ],
      characterNames: [person, alias],
      goodSummary: frame + scenario.valid,
      badSummary: frame + scenario.invalid,
      required: scenario.valid,
      forbidden: scenario.invalid,
    }
  })
}

export const CAPACITY_PROFILES = {
  '5m': { chapters: 2_000, charactersPerChapter: 2_500 },
  '12m': { chapters: 4_000, charactersPerChapter: 3_000 },
} as const

/** 逐章生成纯合成正文，标点用于断句，按项目字数规则不计入有效字数。 */
export function* generateCapacityChapters(profile: keyof typeof CAPACITY_PROFILES) {
  const { chapters, charactersPerChapter } = CAPACITY_PROFILES[profile]
  for (let chapter = 1; chapter <= chapters; chapter++) {
    const { person, clue } = storyIdentity((chapter - 1) % (PEOPLE.length * PLACES.length))
    const passage = `${person}在渡口整理${clue}并抄下当天的潮汐记号留给下一班守夜人`
    let remaining = charactersPerChapter
    const paragraphs: string[] = []
    while (remaining > 0) {
      const paragraph = passage.slice(0, remaining)
      paragraphs.push(paragraph)
      remaining -= paragraph.length
    }
    yield { chapter, text: paragraphs.join('。\n') + '。' }
  }
}
