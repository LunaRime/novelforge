export interface CharacterVoiceProfile {
  /** 角色名 */
  name: string
  /** 语气标签 */
  tone: string[]
  /** 高频词 Top-20 */
  topWords: string[]
  /** 平均句长（字数） */
  avgSentenceLength: number
  /** 典型句式（2-3 句） */
  sampleLines: string[]
  /** 敬语使用频率 (0-1) */
  formalityLevel: number
  /** 感叹词偏好 */
  interjections: string[]
  /** 分析来源章节范围 */
  analyzedChapters: string
  /** 最后更新时间 */
  updatedAt: string
}

/** 多角色笔记按块匹配，避免取到第一个同页角色的声音。块内 JSON 不参与选择角色。 */
export function extractVoiceProfileFromNotes(notes: string, name: string): CharacterVoiceProfile | null {
  if (!notes || !name) return null
  for (const block of notes.split('[VOICE:').slice(1)) {
    const end = block.indexOf(']')
    if (end <= 0 || block.slice(0, end).trim() !== name) continue
    try {
      const parsed = JSON.parse(block.slice(end + 1).trim()) as Partial<CharacterVoiceProfile>
      if (Array.isArray(parsed?.topWords)) return { ...parsed, name } as CharacterVoiceProfile
    } catch { /* 跳过损坏的声音块，保留后续可用档案。 */ }
  }
  return null
}
