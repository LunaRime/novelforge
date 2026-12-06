import { t } from '../../../shared/locale'
import { BaseWorkflowCommand, CommandExecuteParams } from './base-command'
import { useProjectStore } from '../../../stores/project-store'
import { useCharacterStore } from '../../../stores/character-store'
import { getPromptTemplate } from '../../prompt-templates'
import { ChapterPromptBuilder } from '../../prompts/prompt-builder'
import { computeTextStats } from '../../text-stats'
import { ipc } from '../../ipc-client'
import { captureDraftProject, draftIdFromPath } from '../../draft-index'
import { persistWorkflowRevision } from '../draft-feedback'
import { getActiveStyle, appendWritingStyle } from '../../agent/style-registry'
import { chapterCharacterConstraints, readChapterCharacterContext } from '../../characters/chapter-character-context'

import type { ChapterInfo } from '../chapter-workflow'
import type { TextKey } from '../../../shared/locale'

export interface RefineDraftParams {
  draftPath: string
  draftContent: string
  chapterNumber: number
  chapterInfo: ChapterInfo
  mergedGuidance?: string
  userRefinePrompt?: string
  shortSummary?: string
}

export class RefineDraftCommand extends BaseWorkflowCommand<string> {
  constructor(private params: RefineDraftParams) {
    super()
  }

  async execute({ context, callbacks }: CommandExecuteParams): Promise<string> {
    const project = useProjectStore.getState().currentProject
    if (!project) throw new Error(t('error.noProject'))
    const assertProject = captureDraftProject(project.path)
    const scopedCharacters = project.characterPlanning !== undefined

    const draft = this.params.draftContent
    if (!draft) throw new Error(t('error.noDraft'))

    callbacks.log(t('log.refineDraft.starting'))

    const template = getPromptTemplate('refine_chapter')
    if (!template) throw new Error(t('error.templateNotFound').replace('{name}', '修稿'))

    const mergedGuidance = this.params.mergedGuidance || project.novelConfig.globalGuidance || ''
    const userPromptBlock = this.params.userRefinePrompt?.trim()
      ? `★【用户额外修稿指导（绝对优先级）】★：\n${this.params.userRefinePrompt}`
      : ''

    // ⚠️ M 级修复：注入角色声音档案 + 角色状态——修稿模板引用「上方注入的角色声音档案」
    //    但此前从未注入（OOC 校验无基准，修稿者可能把符合人设的台词改歪）；
    //    withGlobalSummary/withShortSummary 此前恒空（无前文基准，修稿可能改写掉与前文咬合的细节）
    let voiceProfileText = ''
    if (!scopedCharacters) try {
      const { loadCharacterVoiceProfiles, formatVoiceForPrompt } = await import('../../character-voice-analyzer')
      assertProject()
      const profiles = await loadCharacterVoiceProfiles()
      assertProject()
      voiceProfileText = formatVoiceForPrompt(profiles)
    } catch { assertProject() /* 同项目声音档案故障可降级，跨项目取消不可吞。 */ }
    assertProject()
    const target = scopedCharacters ? await ipc.invoke('db:draft-get-full', draftIdFromPath(this.params.draftPath)) : null
    assertProject()
    const characterStates = scopedCharacters
      ? [chapterCharacterConstraints(project, this.params.chapterInfo.characters, useCharacterStore.getState().characters), await readChapterCharacterContext(project, this.params.chapterNumber, {
        alternateDraft: !target || target.branchId !== null || target.chapterNumber !== this.params.chapterNumber,
      })].filter(Boolean).join('\n\n')
      : await this.readCharacterStates()
    assertProject()
    const shortSummary = this.params.shortSummary?.trim() || t('inject.review.noContextReference')

    // ==========================================
    // 输出风格注入（C3，与 generate-draft 同款语义）：default.md 存在即追加到既有 config.writingStyle
    // 之后，无 default.md / 读盘失败 → 零变化（修稿首次把 writingStyle 引入 prompt——用户裁决接受新行为）
    // ==========================================
    const activeStyleBody = project.path
      ? ((await getActiveStyle(project.path))?.promptBody ?? '')
      : ''
    assertProject()
    const writingStyleValue = appendWritingStyle(project.novelConfig.writingStyle || '', activeStyleBody)

    const promptBuilder = new ChapterPromptBuilder(template)
      .withDraftContent(draft)
      .withChapterInfo(this.params.chapterInfo)
      .withGlobalGuidance(mergedGuidance)
      .withWritingStyle(writingStyleValue)
      .withGlobalSummary(shortSummary)
      .withShortSummary(shortSummary)
      .withCharacterStates(characterStates)
      .withVoiceProfile(voiceProfileText)
      .withWordNumber(project.novelConfig.wordsPerChapter)
      .withUserRefinePrompt(userPromptBlock)

    assertProject()
    const refined = await this.callLLMWithBuilder(promptBuilder, callbacks, { purpose: 'refine_chapter', writingStage: 'rewrite' }, context)

    const cleanRefined = this.stripThinkingTags(refined)

    assertProject()
    const { parseDraftMeta } = await import('../chapter-workflow')
    assertProject()
    const baseDraft = await parseDraftMeta(this.params.draftPath)
    assertProject()
    if (!baseDraft) throw new Error(t('error.noBaseDraft'))

    const { id: revisionId, revisionIndex: revIndex } = await persistWorkflowRevision({
      baseDraftId: baseDraft.id,
      revisionType: 'refine',
      content: cleanRefined,
      wordCount: computeTextStats(cleanRefined).novelWordCount,
    }, assertProject)

    const { useEditorStore } = await import('../../../stores/editor-store')
    assertProject()
    useEditorStore.getState().openFile({
      id: `diff-${this.params.draftPath}-${revisionId}`,
      name: t('workflow.refineMerge').replace('{n}', String(this.params.chapterNumber)),
      type: 'diff',
      filePath: this.params.draftPath,
      originalContent: this.params.draftContent,
      content: cleanRefined,
      revisionPath: String(revisionId),
      chapterNumber: this.params.chapterNumber,    })

    context.data.refined = cleanRefined
    context.data.refinedPath = this.params.draftPath
    callbacks.log(t('log.refineDraft.done')
      .replace('{chars}', String(cleanRefined.length))
      .replace('{revision}', String(revIndex)))
    return refined
  }

  /** 角色状态（修稿设定咬合基准）— 与 review-chapter 同实现 */
  private async readCharacterStates(): Promise<string> {
    try {
      const allChars = await ipc.invoke('db:character-get-all') as Array<{
        name: string; role: string; tier?: number; currentState?: Record<string, unknown>
      }>
      const tier1: string[] = []
      const tier2: string[] = []

      for (const card of allChars) {
        if (!card.name) continue
        const tier = card.tier ?? (card.role === 'protagonist' || card.role === 'antagonist' ? 1 : 2)
        const cs = card.currentState

        if (!cs) continue

        if (tier === 1) {
          tier1.push(
            t('inject.review.charStateTier1')
              .replace('{name}', () => card.name)
              .replace('{role}', () => this.roleLabel(card.role))
              .replace('{power}', () => String(cs.powerLevel || ''))
              .replace('{location}', () => String(cs.location || ''))
              .replace('{physical}', () => String(cs.physicalState || ''))
              .replace('{mental}', () => String(cs.mentalState || ''))
              .replace('{recent}', () => String(cs.recentEvents || ''))
          )
        } else if (tier === 2) {
          tier2.push(
            t('inject.review.charStateTier2')
              .replace('{name}', () => card.name)
              .replace('{role}', () => t('characterRole.supporting'))
              .replace('{location}', () => String(cs.location || ''))
              .replace('{recent}', () => String(cs.recentEvents || ''))
          )
        }
      }

      const parts: string[] = []
      if (tier1.length > 0) parts.push(tier1.join('\n'))
      if (tier2.length > 0) parts.push(tier2.join('\n'))
      return parts.length > 0 ? parts.join('\n') : t('common.noneYetPlaceholder')
    } catch { return t('common.readFailedPlaceholder') }
  }

  private roleLabel(role?: string): string {
    if (!role) return t('common.unknownWord')
    const known: Record<string, TextKey> = {
      protagonist: 'characterRole.protagonist',
      antagonist: 'characterRole.antagonist',
      supporting: 'characterRole.supporting',
      extra: 'characterRole.extra',
    }
    return known[role] ? t(known[role]) : role
  }
}
