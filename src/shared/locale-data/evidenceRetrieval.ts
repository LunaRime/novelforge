/** 正式稿证据索引的维护文案。 */
export const evidenceRetrievalTexts = {
  'evidence.title': { 'zh-CN': '证据检索索引', 'en-US': 'Evidence index', 'ru-RU': 'Индекс источников' },
  'evidence.description': { 'zh-CN': '索引来自已定稿正文，重建期间可继续写作。', 'en-US': 'The index uses accepted chapters. You can keep writing while it rebuilds.', 'ru-RU': 'Индекс использует утверждённые главы. Во время перестроения можно продолжать работу.' },
  'evidence.notBuilt': { 'zh-CN': '尚未建立证据索引。', 'en-US': 'The evidence index has not been built.', 'ru-RU': 'Индекс источников ещё не создан.' },
  'evidence.ready': { 'zh-CN': '索引包含 {sources} 个来源、{chunks} 个文本块。', 'en-US': 'The index covers {sources} sources and {chunks} passages.', 'ru-RU': 'В индексе {sources} источников и {chunks} фрагментов.' },
  'evidence.stale': { 'zh-CN': '正式稿已有变更，可重建索引。', 'en-US': 'Accepted chapters have changed. You can rebuild the index.', 'ru-RU': 'Утверждённые главы изменились. Индекс можно перестроить.' },
  'evidence.buildLexical': { 'zh-CN': '构建全文索引', 'en-US': 'Build full-text index', 'ru-RU': 'Создать полнотекстовый индекс' },
  'evidence.buildSemantic': { 'zh-CN': '构建混合索引', 'en-US': 'Build hybrid index', 'ru-RU': 'Создать гибридный индекс' },
  'evidence.semanticConfirm': { 'zh-CN': '混合索引会调用当前配置的向量模型处理已定稿正文。远端模型可能产生费用。', 'en-US': 'Building a hybrid index processes accepted chapters with the configured embedding model. Remote models may incur charges.', 'ru-RU': 'Для гибридного индекса утверждённые главы обрабатываются настроенной векторной моделью. Внешний сервис может взимать плату.' },
  'evidence.running': { 'zh-CN': '正在构建证据索引。', 'en-US': 'Building the evidence index.', 'ru-RU': 'Создаётся индекс источников.' },
  'evidence.cancelled': { 'zh-CN': '已取消重建。', 'en-US': 'Index rebuild cancelled.', 'ru-RU': 'Перестроение индекса отменено.' },
  'evidence.failed': { 'zh-CN': '索引构建失败，可重试。', 'en-US': 'Index rebuild failed. You can retry.', 'ru-RU': 'Не удалось перестроить индекс. Попробуйте снова.' },
  'evidence.modelUnavailable': { 'zh-CN': '当前未配置可识别维度的向量模型，可使用全文索引。', 'en-US': 'Configure an embedding model with known dimensions, or build a full-text index.', 'ru-RU': 'Настройте векторную модель с известной размерностью или создайте полнотекстовый индекс.' },
} as const
