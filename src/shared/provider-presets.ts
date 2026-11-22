/**
 * 服务商预设配置 — 共享类型定义
 * 渲染进程与主进程共同使用，持久化在 ~/.novelforge/provider-presets.json
 */
import type { ModelProfile } from './ipc-channels'
import type { LLMProtocol } from './llm-protocols'
import { PI_AI_MODEL_SPECS, PI_AI_PROVIDER_PRESETS } from './model-specs.generated'

/** 单个模型的预设 — name + 该模型的 token 规格 */
export interface ModelPreset {
  name: string
  /** 单次请求最大**输出** token 数（发给 API 的 max_tokens） */
  maxTokens: number
  /**
   * 上下文窗口（**可省略**）。省略时由 `presetModelDefaults` 兜底：
   * 生成模型取 `DEFAULT_CONTEXT_WINDOW_TOKENS`（1M，2026-10-17 百万时代），
   * 向量模型取 `maxTokens`（旧行为，不给向量模型编造窗口）。
   *
   * 已知窗口可以显式记录，即使恰好等于默认值。缺少规格时由生成目录补齐，
   * 目录也缺失时保留回退来源，供实发预算识别。
   *
   * ⚠️ 本文件会持久化到 `~/.novelforge/provider-presets.json`，新增字段**一律可选**，
   * 否则旧文件读进来会缺字段。
   */
  contextWindow?: number
}

/** 单个服务商的预设配置 */
export interface ProviderPreset {
  /** 服务商唯一标识（内置值如 openai/deepseek，用户可自定义如 my-proxy） */
  provider: string
  /** 界面显示名称，缺省时使用 provider ID */
  displayName?: string
  /** 默认 API 地址 */
  baseUrl: string
  /** 默认调用协议（单源：src/shared/llm-protocols.ts；openai 兼容 / gemini 原生 / anthropic 原生） */
  protocol: LLMProtocol
  /** 支持的生成模型列表（含各自的 maxTokens） */
  models: ModelPreset[]
  /** 支持的向量模型列表（embedding 模型不需要 maxTokens） */
  embeddingModels: string[]
}

/**
 * 百万上下文时代的**生成模型**默认窗口（2026-10-17）。
 *
 * 规格来源（手写预设 / pi-ai 生成表）都缺省时用它，而**不再回落 `maxTokens`** ——
 * 后者是单次请求的**输出上限**（NF 全局 `MAX_TOKENS_CAP` = 131072），拿它当窗口，
 * 新增的未知模型就只拿到 131k 上下文，与 300K / 600K / 1M 的上下文档位脱节。
 *
 * ⚠️ 只适用于生成模型：向量模型没有「上下文窗口」概念，仍按 `maxTokens` 回落。
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000

/**
 * 勾选某个模型时，它的**逐模型设置初值**（2026-09-25，供供应商账户同步用）。
 *
 * 窗口与输出上限**分开兜底**（两者含义不同、不可互相推导）：
 * - `contextWindow`：手写 `model.contextWindow` → pi-ai `spec.contextWindow` →
 *   生成模型 `DEFAULT_CONTEXT_WINDOW_TOKENS` / 向量模型 `maxTokens`（旧行为，避免编造向量窗口）
 * - `maxTokens`：手写 → pi-ai → 131072（NF 全局输出上限，保持不动）
 *
 * 用途：账户同步**新建**派生条目时用；**已存在**的条目不碰（用户的逐模型调参是权威值）。
 */
export function presetModelDefaults(
  provider: string,
  modelName: string,
): Pick<ModelProfile, 'maxTokens' | 'contextWindow' | 'contextWindowSource'> & { purposes: Array<'generation' | 'embedding'> } {
  const preset = BUILTIN_PRESETS.find((p) => p.provider === provider)
  const isEmbedding = preset?.embeddingModels.includes(modelName) || looksLikeEmbeddingModel(modelName)
  const model = preset?.models.find((m) => m.name === modelName)
  // 规格来源三级（2026-09-28 目录移植）：NF 手写字面量优先 → pi-ai 生成表补缺 → 常量兜底
  const spec = PI_AI_MODEL_SPECS[provider]?.[modelName]
  const maxTokens = model?.maxTokens ?? spec?.maxTokens ?? 131072
  const knownContextWindow = model?.contextWindow ?? spec?.contextWindow

  return {
    maxTokens,
    contextWindow: knownContextWindow ?? (isEmbedding ? maxTokens : DEFAULT_CONTEXT_WINDOW_TOKENS),
    // 目录默认值用于显示；预算在没有已知窗口时单独使用保守回退。
    ...(knownContextWindow === undefined ? { contextWindowSource: 'fallback' } : {}),
    purposes: [isEmbedding ? 'embedding' : 'generation'],
  }
}

/**
 * 某 provider 的**内置模型目录全集**（v3 §3.3）—— 账户 `modelNames` 缺省/空数组时的继承源。
 *
 * 三个来源，按序去重（先到者保留原位）：
 *   ① 手写预设 `models` 序 → ② 手写 `embeddingModels` 序 → ③ `PI_AI_MODEL_SPECS[provider]` 的键（pi-ai 移植目录）。
 *
 * ③ 不是可有可无的补丁：moonshot / xiaomi / groq / openrouter 这几家手写 `models` 是**刻意留空**的
 * （见下方预设注释：「模型名周周在变，硬编码等于编造」），生成表就是它们唯一的离线目录来源；
 * 对 deepseek / anthropic / bigmodel 则是把生成表里的额外型号补齐到继承目录里。
 * 顺序有意义：账户继承后物化出的派生条目顺序、设置页目录区的行序都取自这里。
 *
 * 三个来源都没有的 provider（如 `custom`）→ 空数组：继承态下不产生任何条目 ——
 * 编不出来的目录不能假装有（用户走「获取可用模型」拿真实清单）。
 */
export function builtinCatalogFor(provider: string): string[] {
  const preset = BUILTIN_PRESETS.find((p) => p.provider === provider)
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of [
    ...(preset?.models.map((m) => m.name) ?? []),
    ...(preset?.embeddingModels ?? []),
    ...Object.keys(PI_AI_MODEL_SPECS[provider] ?? {}),
  ]) {
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/**
 * 模型名像不像向量模型 —— 仅在**预设没写**时兜底（新增的供应商 `embeddingModels` 一律留空，
 * 靠「获取可用模型」拿真实清单，所以这里需要一条名字层面的判据）。
 *
 * ⚠️ **已知覆盖不全**：`bge-m3` / `bge-large` 这类名字不含 `embed` 的会判成生成模型，
 * 而 `ModelForm` 的用途由所属分区决定、**表单里改不了** → 勾错就没有出路。
 * 真要在意，得在账户的勾选清单上给每行一个显式的用途开关（属 UI 决策，另议）。
 */
const EMBEDDING_NAME = /embed|bge|gte-|(^|[-_/])e5([-_/]|$)|reranker/i

export function looksLikeEmbeddingModel(modelName: string): boolean {
  return EMBEDDING_NAME.test(modelName)
}

/** 内置默认预设（首次启动时写入持久化文件） */
export const BUILTIN_PRESETS: ProviderPreset[] = [
  {
    provider: 'openai',
    displayName: 'OpenAI',
    baseUrl: 'https://api.openai.com',
    protocol: 'openai',
    models: [
      { name: 'gpt-5.6-sol', maxTokens: 131072 },
      { name: 'gpt-5.6-terra', maxTokens: 131072 },
      { name: 'gpt-5.6-luna', maxTokens: 131072 },
      { name: 'gpt-5.4-mini', maxTokens: 131072 },
      { name: 'gpt-5.4-nano', maxTokens: 131072 },
    ],
    embeddingModels: ['text-embedding-3-small', 'text-embedding-3-large', 'text-embedding-ada-002'],
  },
  {
    provider: 'deepseek',
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    protocol: 'openai',
    models: [
      // 2026-10 对齐 DSH 0.2.1-rc.1 官方目录（packages/llm/llm-deepseek/src/models.ts）：
      //   deepseek-flash = DeepSeek-V4.1-Flash（默认；1M 窗口 / 384k 输出能力，支持图片输入）
      //   deepseek-v4-pro = DeepSeek-V4-Pro（1M 窗口 / 384k 输出能力）
      // 规格与 pi-ai 1.1.0 生成表一致（contextWindow 1,000,000 / maxTokens 384,000）。
      // ⚠️ NF 全局输出上限 MAX_TOKENS_CAP = 131072（设置页与主进程同一常量），故这里
      //    maxTokens 仍取 131072；contextWindow 必须显式写真实窗口 —— 缺字段会被读取路径
      //    用 maxTokens 兜底，用户实际只拿到 131k 上下文（2026-10-17 真机配置即如此）。
      { name: 'deepseek-flash', maxTokens: 131072, contextWindow: 1000000 },
      { name: 'deepseek-v4-pro', maxTokens: 131072, contextWindow: 1000000 },
      // 旧 ID 保留（pi-ai 1.1.0 官方目录已不列；存量配置/账户仍可能引用）
      { name: 'deepseek-v4-flash', maxTokens: 131072, contextWindow: 1000000 },
    ],
    embeddingModels: [],
  },
  {
    /** 智谱 BigModel — OpenAI 兼容协议，API 路径为 /v4 */
    provider: 'bigmodel',
    displayName: 'BigModel（智谱）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    protocol: 'openai',
    models: [
      { name: 'glm-5.2', maxTokens: 131072 },
      { name: 'glm-5.1', maxTokens: 131072 },
      { name: 'glm-5', maxTokens: 131072 },
      { name: 'glm-5-turbo', maxTokens: 131072 },
      { name: 'glm-4.7', maxTokens: 131072 },
      { name: 'glm-4.7-flashx', maxTokens: 131072 },
      { name: 'glm-4.6', maxTokens: 131072 },
      { name: 'glm-4.5', maxTokens: 65536 },
      { name: 'glm-4.5-air', maxTokens: 98304 },
    ],
    embeddingModels: ['embedding-3'],
  },
  {
    provider: 'gemini',
    displayName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    protocol: 'gemini',
    models: [
      { name: 'gemini-3.1-pro-preview', maxTokens: 65536 },
      { name: 'gemini-3.6-flash', maxTokens: 65536 },
      { name: 'gemini-3.5-flash', maxTokens: 65536 },
      { name: 'gemini-3-flash-preview', maxTokens: 65536 },
    ],
    embeddingModels: ['text-embedding-004'],
  },
  {
    provider: 'ollama',
    displayName: 'Ollama（本地）',
    baseUrl: 'http://localhost:11434',
    protocol: 'openai',
    models: [
      { name: 'llama3.3', maxTokens: 4096 },
      { name: 'llama3.2', maxTokens: 4096 },
      { name: 'qwen2.5', maxTokens: 8192 },
      { name: 'qwen2.5-coder', maxTokens: 8192 },
      { name: 'mistral', maxTokens: 4096 },
      { name: 'phi4', maxTokens: 4096 },
      { name: 'gemma3', maxTokens: 8192 },
    ],
    embeddingModels: ['nomic-embed-text', 'mxbai-embed-large', 'bge-m3'],
  },
  // ===== 2026-09-25 补充：市面上常见的 OpenAI 兼容服务 =====
  //
  // ⚠️ 这些条目的 `models` **刻意留空**：
  //   ① 模型名在这个行业里周周在变，硬编码等于编造，且会误导用户去点一个已下线的名字；
  //   ② 供应商账户的「获取可用模型」就是为此存在的 —— 它打 `GET {baseUrl}/v1/models`
  //      拿到**真实**清单，比任何内置列表都准（上面几个老条目是历史遗留，暂不动）。
  //
  // baseUrl 的写法必须让 `buildOpenAIUrl` 拼出正确端点（它会补 `/v1/...`）：
  // 末尾**不要**带 `/v1`（已带版本段的地址不会再补，但留空更统一）。
  {
    /**
     * Anthropic Claude —— **原生 Messages API**（2026-09-28 起，`electron/llm/anthropic-provider.ts`）。
     *
     * 此前走官方 OpenAI SDK 兼容层（beta）——兼容层的问题（response_format 被静默忽略、
     * 非生产就绪）随原生协议一并脱离。**如实保留的限制**：
     *   - `temperature` 上限 1（Anthropic API 固有，非兼容层特有；provider 侧钳到 [0,1]）
     *   - 无 `response_format` 等价参数 → JSON 约束仍依赖提示词与调用方提取兜底（与兼容层持平，非回归）
     *   - prompt 缓存需显式 cache_control 块，本仓暂不发送
     *
     * baseUrl 用裸域名（`https://api.anthropic.com`）：provider 侧归一化后拼 `/v1/messages`。
     */
    provider: 'anthropic',
    displayName: 'Anthropic（Claude）',
    baseUrl: 'https://api.anthropic.com',
    protocol: 'anthropic',
    models: [
      { name: 'claude-opus-5-5', maxTokens: 64000 },
      { name: 'claude-sonnet-5', maxTokens: 64000 },
      { name: 'claude-fable-5-1', maxTokens: 64000 },
      { name: 'claude-haiku-4-5-20251001', maxTokens: 32000 },
    ],
    embeddingModels: [],
  },
  {
    /**
     * 小米 MiMo API 开放平台 —— OpenAI 兼容：`https://api.xiaomimimo.com/v1`。
     * 按量付费用这个地址；订阅制（Token Plan）是分区地址（`token-plan-{cn,sgp,ams}.xiaomimimo.com`），
     * 用户可在「自定义设置 → API 地址」里改。
     *
     * ⚠️ 模型列表留空：小米的模型 ID 会随版本变，不硬编码；点「获取可用模型」拿真实清单
     * （该地址支持 `/v1/models`），失败则手工填。
     */
    provider: 'xiaomi',
    displayName: '小米 MiMo',
    baseUrl: 'https://api.xiaomimimo.com',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'moonshot',
    displayName: 'Moonshot（Kimi）',
    baseUrl: 'https://api.moonshot.cn',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    /** 阿里云通义千问 —— OpenAI 兼容通道在 /compatible-mode/v1（由 buildOpenAIUrl 补 /v1） */
    provider: 'dashscope',
    displayName: '通义千问（DashScope）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'siliconflow',
    displayName: 'SiliconFlow（硅基流动）',
    baseUrl: 'https://api.siliconflow.cn',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    /** 聚合网关：一个 key 通多家模型，配合「获取可用模型」尤其好用 */
    provider: 'openrouter',
    displayName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'groq',
    displayName: 'Groq',
    baseUrl: 'https://api.groq.com/openai',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'mistral',
    displayName: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'xai',
    displayName: 'xAI（Grok）',
    baseUrl: 'https://api.x.ai',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'yi',
    displayName: '零一万物（Yi）',
    baseUrl: 'https://api.lingyiwanwu.com',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'stepfun',
    displayName: '阶跃星辰（StepFun）',
    baseUrl: 'https://api.stepfun.com',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  {
    provider: 'baichuan',
    displayName: '百川智能',
    baseUrl: 'https://api.baichuan-ai.com',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
  // pi-ai（MIT）移植的新供应商（2026-09-28）——数据见 model-specs.generated.ts；
  // minimax / kimi 系走 anthropic 原生协议（正因新增该协议才可服务）；
  // 自定义条目保持在数组**最后**（UI 按数组序渲染）
  ...PI_AI_PROVIDER_PRESETS,
  {
    provider: 'custom',
    displayName: '自定义',
    baseUrl: '',
    protocol: 'openai',
    models: [],
    embeddingModels: [],
  },
]
