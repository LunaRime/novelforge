import { afterEach, expect, it } from 'vitest'
import { SUPPORTED_LOCALES, setCurrentLocale } from '../../shared/locale'
import { BUILTIN_PROMPTS, localizeTemplate } from '../prompt-templates'
import { BasePromptBuilder } from './prompt-builder'

const variables = (text = '') => [...new Set(text.match(/\{\{[a-zA-Z_]\w*\}\}/g) ?? [])].sort()
afterEach(() => setCurrentLocale('zh-CN'))

it('逐个检查内置模板原始语言列，明确列出尚未翻译的变体', () => {
  const gaps = []
  for (const template of BUILTIN_PROMPTS) {
    for (const lang of ['en-US', 'ru-RU'] as const) {
      for (const field of ['content', 'systemRole', 'systemSuffix'] as const) {
        if (!template[field]) continue
        const variants = { content: template.contentLocales, systemRole: template.systemRoleLocales, systemSuffix: template.systemSuffixLocales }
        const value = variants[field]?.[lang]
        if (!value?.trim()) gaps.push([template.key, field, lang].join('/'))
        else expect(variables(value), template.key + lang + field).toEqual(variables(template[field]))
      }
    }
  }
  expect(gaps.sort()).toMatchInlineSnapshot(`
    [
      "chapter_blueprint/content/ru-RU",
      "chapter_blueprint_chunk/content/ru-RU",
      "character_dynamics/systemSuffix/ru-RU",
      "consistency_check/systemSuffix/ru-RU",
      "extract_initial_characters/content/ru-RU",
      "first_chapter_draft/systemSuffix/ru-RU",
      "generate_chapter_notes/content/ru-RU",
      "generate_global_config/systemSuffix/ru-RU",
      "infer_novel_config/content/ru-RU",
      "infer_novel_config_with_vectors/content/ru-RU",
      "infer_single_chapter_blueprint/content/ru-RU",
      "next_chapter_draft/systemSuffix/ru-RU",
      "premise/systemSuffix/ru-RU",
      "refine_chapter/systemSuffix/ru-RU",
      "refine_from_review/systemSuffix/ru-RU",
      "synopsis/systemSuffix/ru-RU",
      "update_character_cards/content/ru-RU",
      "world_building/systemSuffix/ru-RU",
    ]
  `)
})

it('按三语构造提示并保持作品语言和协议标记', () => {
  class Replay extends BasePromptBuilder {
    fill(names: string[]) {
      for (const token of names) this.variables[token.slice(2, -2)] = '7'
      return this
    }
  }
  for (const lang of SUPPORTED_LOCALES) {
    setCurrentLocale(lang)
    for (const template of BUILTIN_PROMPTS) {
      const localized = localizeTemplate(template, lang)
      const text = new Replay(localized).fill(variables(localized.content + (localized.systemSuffix ?? ''))).build('zh-CN')
      expect(variables(text), template.key).toEqual([])
      expect(text).toContain('使用 中文 输出')
      if (localized.systemSuffix?.includes('无变化')) expect(text).toContain('无变化')
      if (localized.systemSuffix?.includes('JSON')) expect(text).toContain('JSON')
    }
  }
})
