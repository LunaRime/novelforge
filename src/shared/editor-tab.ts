import type { DiffSession } from '../services/diff/hunk-model'

/** 编辑器 Tab 数据 */
export interface EditorTab {
  id: string
  /** SQLite 草稿 ID，用于生成统一的 doc 标签身份。 */
  docId?: number
  name: string
  type: 'chapter' | 'outline' | 'character' | 'config' | 'diff' | 'chapter-card' | 'world-building' | 'arch-file' | 'version-history' | 'review-report' | 'memory' | 'publication' | 'manuscript-board' | 'world-timeline' | 'tavern'
  /** 未发台词和受众一起跟随标签，切回时不能把私语降为公开。 */
  tavern?: { uid?: string; legacyName?: string; conversationId?: string; returnTabId?: string; tableId?: string
    draft?: string; target?: string; whisper?: boolean }
  filePath?: string
  content?: string
  /** diff 视图的原始内容 */
  originalContent?: string
  dirty?: boolean
  /** 固定 Tab，不可关闭 */
  pinned?: boolean
  /** 修稿文件路径（三栏合并用） */
  revisionPath?: string
  /** 审稿报告内容（供「根据意见修稿」使用） */
  reviewReport?: string
  /** 草稿所属章节号 */
  chapterNumber?: number
  /** 审稿报告存放路径 */
  reportPath?: string
  /** 行内建议保存在当前内存标签，切换视图时保留，重开作品时从已保存正文开始。 */
  inlineSession?: DiffSession
}

