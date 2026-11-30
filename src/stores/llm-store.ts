import { t } from '../shared/locale'
import { create } from 'zustand'
import { ipc } from '../services/ipc-client'
import { renderLog } from '../services/render-logger'
import { toast } from '../components/ui/Toast'
import { getThinkingTemperature } from './thinking-store'
import { STRUCTURED_JSON_TEMPERATURE } from '../shared/thinking-level'

/**
 * 正在删除中的模型 id（防重复点击）—— 真机反馈：删除耗时较长且删除按钮**没有任何等待反馈**，
 * 用户会连点多次；每次点击都会发出一个 llm:delete-model。
 */
const deletingModelIds = new Set<string>()
import type { ModelProfile, LLMModelCandidate, LLMResponse, LLMFailureCode, LLMRequest, LLMToolCall, TokenUsage, ProviderAccount, CredentialInfo, ProviderModelQuery } from '../shared/ipc-channels'
import type { ModelOverrides } from '../shared/provider-accounts'
import { normalizeModelProfile } from '../shared/llm-constants'
import { preflightTextRequest } from '../shared/llm-request-budget'
import { ModelRouter, type CallPurpose, type ModelRouteConfig, type ModelTier, DEFAULT_ROUTE_CONFIG } from '../services/llm/model-router'

/** 流式生成的回调 */
interface StreamCallbacks {
  onChunk?: (chunk: string) => void
  onDone?: (fullText: string, usage?: TokenUsage, toolCalls?: LLMToolCall[]) => void
  onError?: (error: string, code?: LLMFailureCode) => void
}

/**
 * 请求温度解析：显式 > JSON 模式兜底 0.3 > 全局思考等级。
 *
 * JSON 兜底必须放在这里而不只是 `callLLM`：部分工作流（spawn-reviewers、
 * 多草稿评分、architecture-workflow、character-archive-workflow）直连
 * `generate` / `generateStream`，只传 `responseFormat: json_object`。
 * 若只在 workflow 命令层兜底，Max 档会把它们拉到 1.2。
 */
function resolveRequestTemperature(options?: {
  temperature?: number
  responseFormat?: { type: string }
}): number {
  if (options?.temperature !== undefined) return options.temperature
  if (options?.responseFormat?.type === 'json_object') return STRUCTURED_JSON_TEMPERATURE
  return getThinkingTemperature()
}

interface LLMState {
  /** 已配置的模型列表 */
  models: ModelProfile[]
  /** 当前默认生成模型 ID */
  defaultModelId: string | null
  /** 当前默认向量模型 ID */
  defaultEmbeddingModelId: string | null
  /** 正在进行的活跃请求 */
  activeRequests: Map<string, { status: 'running' | 'done' | 'error'; text: string }>
  /** 是否已加载模型配置 */
  loaded: boolean
  /** 模型路由器 */
  modelRouter: ModelRouter | null
  /** 模型路由配置 */
  modelRoutes: ModelRouteConfig
  /** 供应商账户（一份凭据挂多个模型）—— 其派生条目仍在 models 里 */
  providers: ProviderAccount[]
  /**
   * providers.json 的版本号（v3 §5）—— 随 `loadProviders` 一起拿到。
   *
   * 编辑卡打开时记下它、提交时带 `expectedRevision`：期间别处（另一个窗口）改过 → 主进程拒写
   * （conflict）。**必须与 accounts 同一次读取**（同一个快照），否则会拿新版本号去撞一份旧配置。
   */
  providersRevision: number
  /**
   * 凭据状态缓存（ref → `credential:describe` 结果）—— 行上三态灯的数据源（v3 §4.5）。
   *
   * 只在「设置段打开时一次拉全」与写后刷新时更新；缺键 = **describe 未完成/失败**（无灯，
   * 凭据是增强信息，缺它不阻塞行）。
   */
  credentialInfo: Record<string, CredentialInfo>

  // ===== Actions =====
  /** 初始化（加载模型列表 + 默认模型 ID） */
  init: () => Promise<void>
  /** 加载模型列表 */
  loadModels: () => Promise<void>
  /** 加载供应商账户（连同 revision；就地刷新 credentialInfo） */
  loadProviders: () => Promise<void>
  /**
   * 批量查凭据状态并写入 `credentialInfo`。
   *
   * - 不传 `refs` = 全量刷新（**所有已知 ref**：账户的 ∪ 条目（含「其他」卡手工条目）的；
   *   **整体替换**缓存）
   * - 传 `refs` = 定点刷新（**合并**，不动其它条目的已知状态）
   */
  describeCredentials: (refs?: string[]) => Promise<void>
  /**
   * 删除已存的密钥（删除账户前的**凭据步骤**，spec §4.7）。
   *
   * env 影子时主进程会拒绝（`envShadowed`）——调用方应先看 `credentialInfo[ref].writable`，
   * 影子态**跳过**本步（该值由环境提供、不归本页管理）。
   */
  unsetCredential: (ref: string) => Promise<{ success: boolean; error?: string }>
  /** 保存账户（主进程会顺带同步其派生模型条目）→ 成功后重载 models */
  /** modelSpecs：本次采纳的模型规格（拉取所得）；主进程侧"本次优先、回落预设"（2026-09-28） */
  saveProvider: (
    account: ProviderAccount,
    modelSpecs?: Record<string, { contextWindow?: number; maxTokens?: number }>,
    /** 打开编辑卡时记下的版本号（v3 §5）：不符 → 主进程拒写（conflict） */
    expectedRevision?: number,
    /** 用户当场输入的密钥（一次性）；空/缺省 = 不改已存值 */
    apiKeyDraft?: string,
    /** 目录区的行级字段覆盖（v3 T7，key = 模型名；只含改过的字段）—— 缺省 = 一个字段都不动 */
    modelOverrides?: ModelOverrides,
  ) => Promise<{ success: boolean; error?: string; revision?: number; conflict?: boolean }>
  /** 删除账户（连同其派生条目）。⚠️ 调用方须先做引用检查（findModelReferences） */
  deleteProvider: (accountId: string) => Promise<{ success: boolean; error?: string }>
  /** 拉取某凭据下可用的模型（带可选容量规格；失败返回可操作错误文案，不是异常）。
   *  密钥二选一（v3 §4.7）：`apiKeyDraft`（当场输入，优先）→ `apiKeyRef` 解析。
   *  入参形状与 IPC 通道同源（`ProviderModelQuery`）；有内置目录的 provider 由主进程免网络直答。 */
  listProviderModels: (
    credentials: ProviderModelQuery,
  ) => Promise<{ success: boolean; models?: LLMModelCandidate[]; error?: string }>
  /**
   * 保存模型（`apiKeyDraft`：用户当场输入的密钥，一次性；空/缺省 = 不改已存值）。
   *
   * 返回整个结果而不是布尔：主进程会给出拒因码（`keyBlank`/`keyIllegalCharacters`）或技术串，
   * 压成布尔后调用方只能弹一句「未知错误」（T5 评审 m5）。
   */
  saveModel: (model: ModelProfile, apiKeyDraft?: string) => Promise<{ success: boolean; error?: string }>
  /** 删除模型 */
  deleteModel: (modelId: string) => Promise<boolean>
  /** 设置默认生成模型（持久化到 ~/.novelforge/config.json） */
  setDefaultModel: (modelId: string) => void
  /** 设置默认向量模型（持久化到 ~/.novelforge/config.json） */
  setDefaultEmbeddingModel: (modelId: string) => void
  /** 非流式生成 */
  generate: (
    messages: LLMRequest['messages'],
    modelId?: string,
    options?: { responseFormat?: { type: string }; thinking?: boolean; priority?: number; temperature?: number; maxTokens?: number; tools?: LLMRequest['tools'] }
  ) => Promise<LLMResponse>
  /** 流式生成 */
  generateStream: (
    messages: LLMRequest['messages'],
    callbacks: StreamCallbacks,
    modelId?: string,
    options?: { responseFormat?: { type: string }; thinking?: boolean; priority?: number; temperature?: number; tools?: LLMRequest['tools']; maxTokens?: number }
  ) => Promise<string>
  /** 取消生成 */
  cancelGeneration: (requestId: string) => Promise<void>
  /** 测试模型连接（`apiKeyDraft`：表单里刚输入的键，一次性 —— 给了就用它探测） */
  testConnection: (model: ModelProfile, apiKeyDraft?: string) => Promise<{ success: boolean; error?: string }>
  /** 根据 purpose 获取最优模型 ID；tierOverride 供 A 档动态策略直接指定路由层 */
  getModelForPurpose: (purpose: CallPurpose, tierOverride?: ModelTier) => string | null
  /** 按层取模型（A 档动态策略）：层内为空 → 既有降级链 → 用户默认模型 */
  getModelForTier: (tier: ModelTier) => string | null
  /** 更新模型路由配置 */
  updateModelRoutes: (config: Partial<ModelRouteConfig>) => void
}

export const useLLMStore = create<LLMState>()((set, get) => ({
  models: [],
  defaultModelId: null,
  defaultEmbeddingModelId: null,
  providers: [],
  providersRevision: 0,
  credentialInfo: {},
  activeRequests: new Map(),
  loaded: false,
  modelRouter: null,
  modelRoutes: { ...DEFAULT_ROUTE_CONFIG },

  init: async () => {
    if (get().loaded) return
    if (ipc.isElectron) {
      // 先恢复持久化的三层路由配置——router 构造时用持久化配置，autoDetectTiers 只补新模型
      try {
        const saved = await ipc.invoke('llm:get-routes')
        if (saved) set({ modelRoutes: saved })
      } catch { /* 静默：无持久化配置时走自动分配 */ }
    }
    // 从 ~/.novelforge/ 加载模型列表和默认模型 ID
    await Promise.all([get().loadModels(), get().loadProviders()])
    if (ipc.isElectron) {
      const [defaultId, defaultEmbeddingId] = await Promise.all([
        ipc.invoke('llm:get-default-model'),
        ipc.invoke('llm:get-default-embedding-model'),
      ])
      const models = get().models
      const routeConfig = get().modelRoutes
      const router = new ModelRouter(routeConfig, models)
      set({
        defaultModelId: defaultId,
        defaultEmbeddingModelId: defaultEmbeddingId,
        modelRouter: router,
        modelRoutes: router.getConfig(),
        loaded: true,
      })
    } else {
      set({ loaded: true })
    }
  },

  loadModels: async () => {
    if (!ipc.isElectron) return
    try {
      // 迁移归一化：补齐旧配置缺的 contextWindow（取 maxTokens —— 拆字段前消费点读的就是它，
      // 故零行为变化；见 normalizeModelProfile）。**这里是全仓 models 的唯一写入点**，
      // 增删改模型后都会重新加载，所以归一化只需这一处。
      const models = (await ipc.invoke('llm:list-models')).map(normalizeModelProfile)
      const routeConfig = get().modelRoutes
      const router = new ModelRouter(routeConfig, models)
      set({ models, modelRouter: router, modelRoutes: router.getConfig(), loaded: true })
    } catch (e) {
      // 加载失败：置 loaded 终止调用方 useEffect 无限重试（此前失败后每次渲染重试 + 未捕获 rejection）
      renderLog('error', 'LLM', t('log.render.modelListLoadFailed').replace('{err}', () => String(e)))
      set({ loaded: true })
    }
  },

  loadProviders: async () => {
    if (!ipc.isElectron) return
    try {
      // accounts 与 revision 必须是**同一次读**的快照：分开读会拿到「新版本号 + 旧账户」，
      // 编辑卡据此提交时冲突检测形同虚设
      const { accounts, revision } = await ipc.invoke('llm:list-providers')
      set({ providers: accounts, providersRevision: revision })
      await get().describeCredentials()
    } catch (e) {
      renderLog('error', 'LLM', t('log.render.modelListLoadFailed').replace('{err}', () => String(e)))
    }
  },

  describeCredentials: async (refs) => {
    if (!ipc.isElectron) return
    // 全量 = **所有已知 ref**：账户的 + 手工条目（「其他」卡）的。
    // 只收账户会让全量刷新把手工条目的状态一并抹掉（全量是**替换**语义），
    // 于是「已配置（留空保持不变）」会在任一次账户保存后悄悄退回「输入 API 密钥」。
    const list = refs ?? [...new Set([
      ...get().providers.map((p) => p.apiKeyRef),
      ...get().models.map((m) => m.apiKeyRef),
    ].filter((r): r is string => !!r))]
    if (list.length === 0) {
      // 全量刷新且一个 ref 都没有 → 清缓存（定点刷新传空数组时无事可做）
      if (!refs) set({ credentialInfo: {} })
      return
    }
    try {
      const info = await ipc.invoke('credential:describe', list)
      set(refs ? { credentialInfo: { ...get().credentialInfo, ...info } } : { credentialInfo: info })
    } catch (e) {
      // 凭据是增强信息：describe 失败只降级「无灯」，不阻塞行、不弹 toast
      renderLog('error', 'LLM', t('log.render.modelListLoadFailed').replace('{err}', () => String(e)))
    }
  },

  unsetCredential: async (ref) => {
    try {
      const result = await ipc.invoke('credential:unset', ref)
      if (result.success) await get().describeCredentials([ref])
      return result
    } catch (e) {
      return { success: false, error: String(e) }
    }
  },

  saveProvider: async (account, modelSpecs, expectedRevision, apiKeyDraft, modelOverrides) => {
    const result = await ipc.invoke('llm:save-provider', account, modelSpecs, expectedRevision, apiKeyDraft, modelOverrides)
    // 主进程已按 modelNames 同步了 models.json（新建/删除派生条目、更新凭据引用）→ 两边都重载。
    // ⚠️ 判据不是 `success`：凭据写盘失败时 success:false 但**配置已写**（带 revision，spec §4.7）——
    // 不重载的话 UI 停在旧态，用户重试草稿还没有 ref 可挂 → 主进程再分配一个 `_2`。
    if (result.success || result.revision !== undefined) {
      await Promise.all([get().loadProviders(), get().loadModels()])
    }
    // 返回整个结果而不是布尔：调用方要分辨 conflict（版本冲突 → 提示重载、保留草稿）
    // 与普通失败（toast）—— 两者 UI 行为不同（T6 编辑卡）
    return result
  },

  deleteProvider: async (accountId) => {
    const result = await ipc.invoke('llm:delete-provider', accountId)
    // 返回整个结果（不是布尔）：主进程会给出「account not found」这类可操作原因，
    // 布尔会把它们压成一句无信息的失败（删除失败时界面上「点了没反应」的来源）
    if (!result.success) return result
    await Promise.all([get().loadProviders(), get().loadModels()])
    // 与 deleteModel 同理：删账户会连带删掉其派生模型，三层路由里可能还留着它们的 id
    // → 不清会让 ModelRoutingSection 读到不存在的 id 而显示空白
    const alive = new Set(get().models.map((m) => m.id))
    const routes = get().modelRoutes
    // ⚠️ 展开 routes 以保留 strategy —— 否则每次删账户都会把「动态路由」开关静默重置为 static（评审 I2）
    const cleaned: ModelRouteConfig = {
      ...routes,
      elite: routes.elite.filter((id) => alive.has(id)),
      standard: routes.standard.filter((id) => alive.has(id)),
      budget: routes.budget.filter((id) => alive.has(id)),
    }
    if (
      cleaned.elite.length !== routes.elite.length ||
      cleaned.standard.length !== routes.standard.length ||
      cleaned.budget.length !== routes.budget.length
    ) {
      await ipc.invoke('llm:set-routes', cleaned)
      set({ modelRoutes: cleaned })
    }
    return result
  },

  listProviderModels: (credentials) => ipc.invoke('llm:list-provider-models', credentials),

  saveModel: async (model, apiKeyDraft) => {
    const result = await ipc.invoke('llm:save-model', model, apiKeyDraft)
    if (result.success) {
      await get().loadModels()
      // 保存可能**首次分配** apiKeyRef（手工条目）或刚写入密钥 → 顺带刷新凭据状态，
      // 否则「其他」卡的 placeholder / 灯要等到设置段重开才认账
      await get().describeCredentials()
    }
    return result
  },

  deleteModel: async (modelId) => {
    // 防重复点击：删除耗时较长时用户会连点。此前每次点击都会发一个 llm:delete-model，
    // 除第一次外全部命中「model not found」→ 弹多条错误 toast（比「没反应」更糟）。
    // 守卫只覆盖**慢的那一段**（IPC），后面的本地清理很快，不需要一直锁着。
    if (deletingModelIds.has(modelId)) return false
    deletingModelIds.add(modelId)
    let result: { success: boolean; error?: string }
    try {
      result = await ipc.invoke('llm:delete-model', modelId)
    } catch (e) {
      // invoke 本身 reject（超时/主进程异常）也要解锁，否则该模型本次会话内再也删不掉
      deletingModelIds.delete(modelId)
      renderLog('error', 'Save:Model', t('log.render.modelDeleteFailed').replace('{err}', () => String(e)))
      toast.error(t('model.deleteFailed').replace('{error}', () => String(e)))
      return false
    }
    deletingModelIds.delete(modelId)
    if (!result.success) {
      // ⚠️ 真机回归修复（2026-09-13）：此前失败路径**完全静默**（没有 else 分支，无 toast 无日志），
      //   用户只能看到「点击删除按钮没反应」。按 save-feedback-standard 补齐视觉反馈 + 日志。
      const detail = result.error ?? t('status.unknown')
      renderLog('error', 'Save:Model', t('log.render.modelDeleteFailed').replace('{err}', () => detail))
      toast.error(t('model.deleteFailed').replace('{error}', () => detail))
      return false
    }
    if (result.success) {
      // 从三层路由中清理该模型引用（防 ModelRoutingSection 读到已删除 id 显示空白）
      const routes = get().modelRoutes
      // ⚠️ 展开 routes 以保留 strategy —— 否则每次删模型都会把「动态路由」开关静默重置为 static（评审 I2）
      const cleaned: ModelRouteConfig = {
        ...routes,
        elite: routes.elite.filter(id => id !== modelId),
        standard: routes.standard.filter(id => id !== modelId),
        budget: routes.budget.filter(id => id !== modelId),
      }
      set({ modelRoutes: cleaned })
      ipc.invoke('llm:set-routes', cleaned).catch(() => {})
      await get().loadModels()
      // 删除默认生成模型：从剩余生成模型自动选替补（否则所有工作流立即报 noDefaultModel）
      if (get().defaultModelId === modelId) {
        const fallback = get().models.find(m => !m.purposes?.includes('embedding'))
        const nextId = fallback ? fallback.id : null
        set({ defaultModelId: nextId })
        // await + 校验：fire-and-forget 写盘失败会静默（重启后 config.json 指向已删 id）
        try {
          const r = await ipc.invoke('llm:set-default-model', nextId)
          if (!r.success) renderLog('error', 'Save:Model', t('log.render.defaultModelSaveFailed'))
        } catch (e) {
          renderLog('error', 'Save:Model', t('log.render.defaultModelSaveFailed').replace('{err}', () => String(e)))
        }
      }
      // 如果删除的是默认向量模型，清空默认
      if (get().defaultEmbeddingModelId === modelId) {
        set({ defaultEmbeddingModelId: null })
        ipc.invoke('llm:set-default-embedding-model', null).catch(() => {})
      }
    }
    return result.success
  },

  setDefaultModel: async (modelId) => {
    set({ defaultModelId: modelId })
    // await + 校验：写盘失败时主进程 config.json 仍指向旧 id，重启后模型配置失效（P2 修复）
    try {
      const result = await ipc.invoke('llm:set-default-model', modelId)
      if (!result.success) renderLog('error', 'Save:Model', t('log.render.defaultModelSaveFailed'))
    } catch (e) {
      renderLog('error', 'Save:Model', t('log.render.defaultModelSaveFailed').replace('{err}', () => String(e)))
    }
  },

  setDefaultEmbeddingModel: async (modelId) => {
    set({ defaultEmbeddingModelId: modelId })
    try {
      const result = await ipc.invoke('llm:set-default-embedding-model', modelId)
      if (!result.success) renderLog('error', 'Save:Model', t('log.render.defaultModelSaveFailed'))
    } catch (e) {
      renderLog('error', 'Save:Model', t('log.render.defaultModelSaveFailed').replace('{err}', () => String(e)))
    }
  },

  generate: async (messages, modelId, options) => {
    const { defaultModelId, models } = get()
    const mid = modelId ?? defaultModelId
    if (!mid) return { success: false, content: '', error: t('error.noDefaultModel') }
    const budgetError = preflightTextRequest(models.find(model => model.id === mid), messages, options?.maxTokens, options?.tools)
    if (budgetError) return { success: false, content: '', error: budgetError.message, code: budgetError.code }
    return ipc.invoke('llm:generate', {
      modelId: mid,
      messages,
      ...(options?.tools?.length ? { tools: options.tools } : {}),
      ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      temperature: resolveRequestTemperature(options),
      responseFormat: options?.responseFormat as { type: 'json_object' | 'text' } | undefined,
      thinking: options?.thinking,
      priority: options?.priority ?? 10,
    })
  },

  generateStream: async (messages, callbacks, modelId, options) => {
    const { defaultModelId, models } = get()
    const mid = modelId ?? defaultModelId
    if (!mid) {
      callbacks.onError?.(t('error.noDefaultModel'))
      return ''
    }

    // 子 Agent 和工作流在同一次模型选择中完成预检。即使预检通过，主进程仍按实发封套终检。
    const budgetError = preflightTextRequest(models.find(model => model.id === mid), messages, options?.maxTokens, options?.tools)
    if (budgetError) {
      callbacks.onError?.(budgetError.message, budgetError.code)
      return ''
    }

    const requestId = crypto.randomUUID()

    // 注册流式事件监听
    const unsubChunk = ipc.on('llm:stream-chunk', (data) => {
      if (data.requestId === requestId) {
        callbacks.onChunk?.(data.chunk)
      }
    })

    const unsubDone = ipc.on('llm:stream-done', (data) => {
      if (data.requestId === requestId) {
        if (data.toolCalls?.length) callbacks.onDone?.(data.fullText, data.usage, data.toolCalls)
        else callbacks.onDone?.(data.fullText, data.usage)
        cleanup()
      }
    })

    const unsubError = ipc.on('llm:stream-error', (data) => {
      if (data.requestId === requestId) {
        cleanup()
        callbacks.onError?.(data.error, data.code)
      }
    })

    const cleanup = () => {
      unsubChunk()
      unsubDone()
      unsubError()
      const reqs = new Map(get().activeRequests)
      reqs.delete(requestId)
      set({ activeRequests: reqs })
    }

    // 标记活跃请求
    const reqs = new Map(get().activeRequests)
    reqs.set(requestId, { status: 'running', text: '' })
    set({ activeRequests: reqs })

    // 发起流式请求
    await ipc.invoke('llm:generate-stream', requestId, {
      modelId: mid,
      messages,
      ...(options?.tools?.length ? { tools: options.tools } : {}),
      stream: true,
      ...(options?.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      temperature: resolveRequestTemperature(options),
      responseFormat: options?.responseFormat as { type: 'json_object' | 'text' } | undefined,
      thinking: options?.thinking,
      priority: options?.priority ?? 10,
    })

    return requestId
  },

  cancelGeneration: async (requestId) => {
    await ipc.invoke('llm:cancel', requestId)
  },

  testConnection: async (model, apiKeyDraft) => {
    return ipc.invoke('llm:test-connection', model, apiKeyDraft)
  },

  getModelForPurpose: (purpose, tierOverride) => {
    const { modelRouter } = get()
    if (!modelRouter) return get().defaultModelId
    return modelRouter.route(purpose, tierOverride) || get().defaultModelId
  },

  getModelForTier: (tier) => {
    const { modelRouter } = get()
    if (!modelRouter) return get().defaultModelId
    // purpose 传 'default' 占位——tier 覆盖优先，静态映射不参与
    return modelRouter.route('default', tier) || get().defaultModelId
  },

  updateModelRoutes: (config) => {
    // ⚠️ 2026-10-16 修复：此前 router 为 null 时**整段静默 no-op** ——
    //    router 只在 `init()`（AIPanel 挂载时）创建，而设置页可以更早打开（`openSettings('llm')`）。
    //    于是「在模型路由里勾好模型 → 保存」什么都不发生：卡片显示不变、也没落盘，
    //    用户看到的就是「这条路由不显示/不生效」。现在按当前 state 现造一个 router，
    //    保存永远生效（模型列表为空也照样写 routes —— 路由与模型列表是两件事）。
    const { modelRouter } = get()
    const router = modelRouter ?? new ModelRouter(get().modelRoutes, get().models)
    router.updateConfig(config)
    const routes = router.getConfig()
    set({ modelRouter: router, modelRoutes: routes })
    // 持久化到全局配置（重启恢复，此前仅内存导致手动路由重启丢失）
    ipc.invoke('llm:set-routes', routes).catch(() => {})
  },
}))
