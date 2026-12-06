import { BaseWorkflowCommand, CommandExecuteParams } from './base-command'
import { t } from '../../../shared/locale'
import { useProjectStore } from '../../../stores/project-store'
import { useCharacterStore } from '../../../stores/character-store'
import { getPromptTemplate } from '../../prompt-templates'
import { ChapterPromptBuilder } from '../../prompts/prompt-builder'
import { computeTextStats } from '../../text-stats'
import { ipc } from '../../ipc-client'
import { draftUri } from '../../vela-protocol'
import { captureDraftProject } from '../../draft-index'
import { getActiveStyle, appendWritingStyle } from '../../agent/style-registry'
import { readWritingExperience } from '../../agent/writing-experience'
import {
  DIR_PROMPTS
} from '../../../shared/project-paths'
import type { ChapterInfo } from '../chapter-workflow'
import { workflowDraftReceipt } from '../workflow-draft-receipt'
import { chapterCharacterConstraints, readChapterCharacterContext } from '../../characters/chapter-character-context'

export class GenerateDraftCommand extends BaseWorkflowCommand {

  constructor(private chapterInfo: ChapterInfo, private stage: 'write' | 'repair' = 'write') {
    super()
  }

  async execute(params: CommandExecuteParams): Promise<string> {
    const { context, callbacks, step } = params
    const project = useProjectStore.getState().currentProject
    if (!project) throw new Error(t('error.noProject'))
    const assertProject = captureDraftProject(project.path)

    callbacks.log(t('log.generateDraft.assembling'))

    const scopedCharacters = project.characterPlanning !== undefined
    const architecture = await this.readArchitecture(scopedCharacters)
    const projectPrompts = await this.readProjectPrompts(project.path)
    const mergedGuidance = [project.novelConfig.globalGuidance || '', projectPrompts].filter(Boolean).join('\n\n')
    assertProject()
    const receipt = await workflowDraftReceipt(context, step, this.stage)
    assertProject()
    if (context.cancelled) throw new Error(t('error.workflowCancelled'))
    if (receipt?.saved) {
      const saved = receipt.saved
      if (saved.chapterNumber !== this.chapterInfo.chapterNumber || saved.source !== 'write') throw new Error(t('tool.draftConflict'))
      await this.publishDraft(params, saved.id, saved.version, saved.content, mergedGuidance, assertProject)
      return saved.content
    }

    const characterState = scopedCharacters
      ? await readChapterCharacterContext(project, this.chapterInfo.chapterNumber)
      : await this.readCharacterStates()
    assertProject()
    let futureBlueprintsStr = t('inject.noFutureBlueprints')
    if (!scopedCharacters) try {
      const { loadDirectoryBlueprints } = await import('../directory-workflow')
      const allBlueprints = await loadDirectoryBlueprints()
      const futureBlueprintsArr = allBlueprints.filter(
        b => b.chapterNumber > this.chapterInfo.chapterNumber && b.chapterNumber <= this.chapterInfo.chapterNumber + 5
      )
      if (futureBlueprintsArr.length > 0) {
        futureBlueprintsStr = futureBlueprintsArr.map(b => t('inject.futureBlueprintItem')
          .replace(/\{chapter\}/g, () => String(b.chapterNumber))
          .replace(/\{title\}/g, () => b.title)
          .replace(/\{events\}/g, () => b.keyEvents)).join('\n')
      }
    } catch (e) {
      console.warn('[generate-draft] 加载后续蓝图失败，将仅使用当前章节信息生成:', e)
    }

    const isFirstChapter = this.chapterInfo.chapterNumber === 1
    const templateKey = isFirstChapter ? 'first_chapter_draft' : 'next_chapter_draft'
    const template = getPromptTemplate(templateKey)
    if (!template) throw new Error(t('error.templateNotFound').replace('{name}', templateKey))

    // ==========================================
    // 输出风格注入（C3，v1 零代码注册）：default.md 存在即追加到既有 writing_style 值，
    // 无 default.md / 读盘失败 → 零变化（与现状逐字一致）。project.path 空则跳过。
    // ==========================================
    const activeStyleBody = project.path
      ? ((await getActiveStyle(project.path))?.promptBody ?? '')
      : ''
    const writingStyleValue = appendWritingStyle(project.novelConfig.writingStyle || '', activeStyleBody)

    // ==========================================
    // Prompt 构建——按「稳定前缀 → 可变后缀」排列
    // 以最大化 LLM 上下文缓存命中率
    // ==========================================
    const promptBuilder = new ChapterPromptBuilder(template)
      // ---- 缓存命中区（跨章稳定，前缀对齐）----
      .withArchitecture(architecture)
      .withGlobalGuidance(mergedGuidance)
      .withWritingStyle(writingStyleValue)
      .withNovelConfig(scopedCharacters ? { ...project.novelConfig, coreOutline: '', protagonistProfile: '' } : project.novelConfig)
      .withWordNumber(project.novelConfig.wordsPerChapter)
      .withChapterInfo(this.chapterInfo)
      .withFutureBlueprints(futureBlueprintsStr)
      .withUserGuidance(this.chapterInfo.userGuidance?.trim() || t('inject.noUserGuidance'))

    // 流派特化注入（追加在 writing_style 既有值+输出风格之后——与旧语义「文风 + 流派」一致）
    const genreOverride = (await import('../../genre-overrides')).getGenreOverride(
      project.novelConfig.genre,
      project.novelConfig.subGenre,
    )
    if (genreOverride) {
      const genreGuide = (await import('../../genre-overrides')).formatGenreOverrideForPrompt(genreOverride)
      promptBuilder.withWritingStyle(writingStyleValue + '\n\n' + genreGuide)
      callbacks.log(t('log.generateDraft.genreInjected').replace('{genre}', project.novelConfig.genre))
    }

    if (!isFirstChapter) {
      // 智能上下文剪枝：按相关性排序只注入 top-3 最相关章节
      const { pruneChapterContext } = await import('../../smart-context-pruner')
      const pruned = await pruneChapterContext(
        this.chapterInfo.chapterNumber,
        { title: this.chapterInfo.title, keyEvents: this.chapterInfo.keyEvents, characters: this.chapterInfo.characters },
      )
      assertProject()
      const evidence = scopedCharacters ? null : await ipc.invoke('memory-v2:context', this.chapterInfo.chapterNumber - 1).catch(() => null)
      assertProject()
      // 正式记忆只读取前序章节中仍能复验原文的证据，旧工程继续使用蓝图剪枝。
      const chapterTimeline = [pruned.text, evidence].filter(Boolean).join('\n\n')
      callbacks.log(t('log.generateDraft.pruned')
        .replace('{tokens}', String(pruned.tokensUsed))
        .replace('{saved}', String(pruned.tokensSaved)))

      let previousEnding = ''
      try {
        const prevNum = this.chapterInfo.chapterNumber - 1
        const meta = await ipc.invoke('db:draft-get-finalized', prevNum)
        if (meta) {
          const full = await ipc.invoke('db:draft-get-full', meta.id)
          if (full?.content) previousEnding = full.content.slice(-1000)
        }
      } catch { /* 忽略 */ }

      let filteredContext = ''
      try {
        callbacks.log(t('log.generateDraft.searchingKB'))
        // ⚠️ P1 修复：查询不再拼接角色名列表——多主题拼接（title+keyEvents+角色名+提示词）
        //    的 200+ 字符 query 会被 embedding 稀释到与任何单主题都不相似（query 漂移）；
        //    角色信息已通过角色状态注入，检索 query 聚焦本章剧情主题
        let searchQuery = `${this.chapterInfo.title} ${this.chapterInfo.keyEvents}`
        if (this.chapterInfo.knowledgeQueryHint?.trim()) {
          searchQuery += ` ${this.chapterInfo.knowledgeQueryHint.trim()}`
          callbacks.log(t('log.generateDraft.kbHint').replace('{keyword}', this.chapterInfo.knowledgeQueryHint.trim()))
        }
        // 写稿证据按目标章之前的时点检索，保留远期伏笔并逐条复验原文，组包上限为 800 token。
        const { retrieveContextForQuery, DEFAULT_RAG_CONFIG } = await import('../../agent/rag-context-provider')
        const rag = await retrieveContextForQuery(searchQuery, context.writingCallLimits
          ? { ...DEFAULT_RAG_CONFIG, semantic: false } : undefined, this.chapterInfo.chapterNumber)
        filteredContext = rag && rag.formattedContext
          ? rag.formattedContext
          : t('inject.kbNoContent')
      } catch {
        filteredContext = t('inject.kbUnavailable')
      }

      promptBuilder
        // ---- 缓存命中区续（要点时间线按序追加，前缀对齐）----
        .withGlobalSummary(chapterTimeline)
        .withCharacterStates(characterState)
        // ---- 缓存失效区（逐章变化）----
        .withPreviousEnding(previousEnding || t('inject.noPreviousEnding'))

      // 过渡引擎：构建前章场景卡片
      let transitionContext = ''
      try {
        const { buildTransitionContext, formatTransitionForPrompt } = await import('../../chapter-transition-engine')
        const ctx = await buildTransitionContext(this.chapterInfo.chapterNumber)
        transitionContext = formatTransitionForPrompt(ctx)
        if (transitionContext) callbacks.log(t('log.generateDraft.transitionBuilt'))
      } catch { /* 不影响主流程 */ }

      promptBuilder
        // ⚠️ H 级修复：此前 withUserGuidance 连续调用两次，后者覆盖前者——transitionContext
        //（前章场景卡：地点/时间/情绪/在场角色/未解决冲突/关键物品）被静默丢弃，
        // 衔接型幻觉（角色瞬移/冲突蒸发）的源头。合并为一次调用
        .withUserGuidance(
          [this.chapterInfo.userGuidance?.trim(), transitionContext.trim()]
            .filter(Boolean)
            .join('\n\n') || t('inject.noUserGuidance'),
        )
        .withFilteredContext(filteredContext)
        .withShortSummary('')
    }

    // ===== 防缺陷注入（伏笔 / 角色声音 / 设定多样性）=====
    let prompt = promptBuilder.build()
    const antiDefectSections: string[] = []

    // 1. 未回收伏笔（≤5 条，埋设于本章之前）——防止伏笔断裂/提前回收
    try {
      const { loadAllForeshadowing } = await import('../../foreshadowing-manager')
      const all = await loadAllForeshadowing()
      const pending = all
        .filter(f => !f.resolved && (f.setChapter ?? 0) < this.chapterInfo.chapterNumber)
        .sort((a, b) => (b.setChapter ?? 0) - (a.setChapter ?? 0))
        .slice(0, 5)
      if (pending.length > 0) {
        antiDefectSections.push(
          t('inject.unresolvedForeshadowing') + '\n' +
          pending.map((f, i) => t('inject.foreshadowItem')
            .replace(/\{index\}/g, () => String(i + 1))
            .replace(/\{chapter\}/g, () => String(f.setChapter))
            .replace(/\{content\}/g, () => String(f.content))
            .replace(/\{type\}/g, () => String(f.type))).join('\n'),
        )
      }
    } catch { /* 伏笔注入失败不阻断 */ }

    // 2. 角色声音档案（tier1 台词风格，防 OOC）
    if (!scopedCharacters) try {
      const { loadCharacterVoiceProfiles, formatVoiceForPrompt } = await import('../../character-voice-analyzer')
      const profiles = await loadCharacterVoiceProfiles()
      const voicePrompt = formatVoiceForPrompt(profiles)
      if (voicePrompt) antiDefectSections.push(voicePrompt)
    } catch { /* 声音注入失败不阻断 */ }

    // 3. 冷门设定采样（创意多样性，可选非强制）
    try {
      const { sampleColdSettings } = await import('../../agent/tools/setting-sampler.tool')
      const cold = await sampleColdSettings(2)
      if (cold) antiDefectSections.push(t('inject.creativityDiversity') + '\n' + cold)
    } catch { /* 采样失败不阻断 */ }

    // 4. 偏好记忆注入（用户历史替换对——"偏好 X 而非 Y"，优先使用用户表达）
    try {
      const { getTopPreferences } = await import('../../preferences')
      const prefs = await getTopPreferences(5)
      if (prefs.length > 0) {
        antiDefectSections.push(
          t('inject.userPreferencesTitle') + '\n' +
          prefs.map(p => t('inject.userPreferenceItem')
            .replace(/\{userText\}/g, () => String(p.userText))
            .replace(/\{aiText\}/g, () => String(p.aiText))
            .replace(/\{count\}/g, () => String(p.count))).join('\n') +
          t('inject.userPreferenceFooter')
            .replace(/\{aiTexts\}/g, () => prefs.map(p => String(p.aiText)).join('」「')),
        )
      }
    } catch { /* 偏好注入失败不阻断 */ }

    // ⚠️ M 级修复：超限降级——provider 静默截断会恰好截掉 prompt 尾部的角色状态/伏笔清单
    //    （幻觉高发段）。按优先级从尾部裁剪低关键段（设定采样/偏好在后，伏笔/声音档案在前），
    //    始终保留至少一段防缺陷注入
    assertProject()
    const constraints = chapterCharacterConstraints(project, this.chapterInfo.characters, useCharacterStore.getState().characters)
    const assemblePrompt = () => promptBuilder.build() + (constraints ? '\n\n' + constraints : '')
      + (antiDefectSections.length > 0 ? '\n\n---\n\n' + antiDefectSections.join('\n\n---\n\n') : '')
    prompt = assemblePrompt()

    // Token 预算管控：中文约 1.5 字符/token，预留 4K 给输出
    const TOKEN_BUDGET = 28000
    const estimate = (p: string) => Math.ceil(p.length / 1.5)
    let removedSections = 0
    while (estimate(prompt) > TOKEN_BUDGET && antiDefectSections.length > 1) {
      antiDefectSections.pop()
      removedSections++
      prompt = assemblePrompt()
    }
    if (removedSections > 0 || estimate(prompt) > TOKEN_BUDGET) {
      callbacks.log(t('log.generateDraft.tokenOverBudget')
        .replace('{estimated}', String(estimate(prompt)))
        .replace('{budget}', String(TOKEN_BUDGET))
        .replace('{removed}', String(removedSections)))
    }

    callbacks.log(t('log.generateDraft.calling'))

    // staticContext：架构入 system 前缀（同项目连续调用缓存命中 + 模型遵从度更高）
    // 注意：必须传注入后的 prompt 字符串而非 builder —— callLLMWithBuilder 会重新 build() 丢失防缺陷注入
    const preference = await readWritingExperience('writing', project.path)
    assertProject()
    const systemRole = [promptBuilder.getSystemRole(), preference].filter(Boolean).join('\n\n')
    const draftText = await this.callLLM(prompt, systemRole, callbacks, { staticContext: architecture, purpose: 'draft_chapter', writingStage: 'draft' }, context)
    const cleanDraftText = this.stripThinkingTags(draftText)

    // 落于数据库（wordCount 用统一"有效字数"口径：汉字 + 英文单词，非 length）
    const novelWordCount = computeTextStats(cleanDraftText).novelWordCount
    assertProject()
    const nextVersion: number = await ipc.invoke('db:draft-next-version', this.chapterInfo.chapterNumber)
    assertProject()
    if (context.cancelled) throw new Error(t('error.workflowCancelled'))
    const createResult = await ipc.invoke('db:draft-create', {
      ...receipt?.scope,
      chapterNumber: this.chapterInfo.chapterNumber,
      version: nextVersion,
      allocateVersion: true,
      source: 'write',
      content: cleanDraftText,
      wordCount: novelWordCount,
    })

    assertProject()
    if (!createResult.success) throw new Error(t('error.saveFailed').replace('{error}', createResult.error ?? ''))
    if (typeof createResult.id !== 'number' || !Number.isSafeInteger(createResult.id) || createResult.id <= 0) {
      throw new Error(t('error.noBaseDraft'))
    }
    const committed = receipt ? (await workflowDraftReceipt(context, step, this.stage))?.saved : undefined
    assertProject()
    const savedContent = committed?.content ?? cleanDraftText
    const savedVersion = committed?.version ?? createResult.version ?? nextVersion
    await this.publishDraft(params, createResult.id, savedVersion, savedContent, mergedGuidance, assertProject)
    return committed?.content ?? draftText
  }

  private async publishDraft(
    { context, callbacks }: CommandExecuteParams, id: number, version: number, content: string,
    mergedGuidance: string, assertProject: () => void,
  ): Promise<void> {
    const pseudoPath = draftUri(id)
    context.data.draftId = id
    context.data.draft = content
    context.data.draftContent = content
    context.data.draftPath = pseudoPath
    context.data.chapterNumber = this.chapterInfo.chapterNumber
    context.data.chapterInfo = this.chapterInfo
    context.data.mergedGuidance = mergedGuidance
    context.data.shortSummary = ''

    useProjectStore.getState().refreshFileTree()
    try {
      const { useDraftStore } = await import('../../../stores/draft-store')
      await useDraftStore.getState().loadAllDrafts()
    } catch { /* 忽略 */ }

    assertProject()
    try {
      const { useEditorStore } = await import('../../../stores/editor-store')
      assertProject()
      useEditorStore.getState().openFile({
        id: pseudoPath,
        name: t('draft.versionName')
          .replace(/\{chapter\}/g, () => String(this.chapterInfo.chapterNumber))
          .replace(/\{title\}/g, () => this.chapterInfo.title)
          .replace(/\{version\}/g, () => String(version)),
        type: 'chapter',
        filePath: pseudoPath,
        content,
      })
    } catch { /* 忽略 */ }

    callbacks.log(t('log.generateDraft.saved')
      .replace('{version}', String(version))
      .replace('{words}', String(computeTextStats(content).novelWordCount)))
  }

  // --- 抽取自原文件的辅助方法 ---
  private async readArchitecture(scopedCharacters: boolean): Promise<string> {
    const core = await ipc.invoke('db:project-core-get')
    // 角色规划项目只沿用世界设定；全卷大纲和完整人物图谱可能提前透露身份。
    if (scopedCharacters) return core?.worldbuilding?.trim() ?? ''
    const parts: string[] = []
    if (core?.premise) parts.push(core.premise.trim())
    if (core?.charactersArch) parts.push(core.charactersArch.trim())
    if (core?.worldbuilding) parts.push(core.worldbuilding.trim())
    if (core?.synopsis) parts.push(core.synopsis.trim())
    return parts.join('\n\n---\n\n')
  }

  private async readProjectPrompts(projectPath: string): Promise<string> {
    try {
      const files = await ipc.invoke('fs:list-dir', `${projectPath}/${DIR_PROMPTS}`)
      const mdFiles = files.filter((f: { isDir: boolean; name: string }) => !f.isDir && f.name.endsWith('.md'))
      if (mdFiles.length === 0) return ''
      const parts: string[] = []
      for (const f of mdFiles) {
        const result = await ipc.invoke('fs:read-file', f.path)
        if (result.success && result.content.trim()) {
          parts.push(t('inject.projectGuidanceTitle')
            .replace(/\{name\}/g, () => f.name.replace(/\.md$/, '')) + '\n' + result.content.trim())
        }
      }
      return parts.join('\n\n')
    } catch { return '' }
  }

  /** 分级角色状态注入 — 核心角色完整档案，配角精简，龙套省略 */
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

        if (!cs || !cs.updatedAtChapter) {
          // 无状态数据 — 仅核心角色记录空档
          if (tier === 1) tier1.push(t('inject.charStateEmpty')
            .replace(/\{name\}/g, () => card.name)
            .replace(/\{role\}/g, () => card.role || t('common.unknownWord')))
          continue
        }

        if (tier === 1) {
          // 核心角色：完整档案
          // ⚠️ 低风险修复：陈旧状态标记——状态停留在早期章节（距当前 >10 章）时提示可能过期，
          //    模型曾把第 3 章的状态当作当前事实使用
          const stale = Number(cs.updatedAtChapter ?? 0) > 0
            && (this.chapterInfo.chapterNumber - Number(cs.updatedAtChapter)) > 10
          tier1.push(
            t('inject.charStateCore')
              .replace(/\{name\}/g, () => card.name)
              .replace(/\{role\}/g, () => card.role || t('common.unknownWord'))
              .replace(/\{power\}/g, () => String(cs.powerLevel || t('common.unknownWord')))
              .replace(/\{location\}/g, () => String(cs.location || t('common.unknownWord')))
              .replace(/\{physical\}/g, () => String(cs.physicalState || t('inject.stateNormal')))
              .replace(/\{mental\}/g, () => String(cs.mentalState || t('inject.stateNormal')))
              .replace(/\{items\}/g, () => String(cs.keyItems || t('inject.stateNone')))
              .replace(/\{chapter\}/g, () => String(cs.updatedAtChapter || 0) + (stale ? t('inject.charStateStale') : ''))
              .replace(/\{events\}/g, () => String(cs.recentEvents || ''))
          )
        } else if (tier === 2) {
          // 配角：精简摘要
          tier2.push(
            t('inject.charStateSupporting')
              .replace(/\{name\}/g, () => card.name)
              .replace(/\{chapter\}/g, () => String(cs.updatedAtChapter || 0))
              .replace(/\{location\}/g, () => String(cs.location || t('inject.stateUnknownLocation')))
              .replace(/\{events\}/g, () => String(cs.recentEvents || ''))
          )
        }
        // tier 3 龙套：不注入，除非蓝图 characters[] 引用
      }

      const parts: string[] = []
      if (tier1.length > 0) parts.push(t('inject.characterStateTitleCore') + '\n' + tier1.join('\n'))
      if (tier2.length > 0) parts.push(t('inject.characterStateTitleSupporting') + '\n' + tier2.join('\n'))
      return parts.length > 0 ? parts.join('\n\n') : t('inject.characterStateNone')
    } catch { return t('inject.characterStateReadFailed') }
  }

}
