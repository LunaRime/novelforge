import type { ModelProfile, LLMModelCandidate, LLMFailureCode, LLMToolCall, LLMToolDefinition } from '../../src/shared/ipc-channels'
import type { ProviderInputMessage } from '../../src/shared/llm-native-input'

/**
 * **已解析密钥**的模型条目（v3 §3.2）—— provider 侧的入参类型。
 *
 * `ModelProfile` 上**没有** `apiKey`（密钥只住在凭据库/env，配置文件与 IPC 都不携带），
 * 于是「把条目交给 provider」这件事在类型上就必经一次 resolve：没解析就没有 `apiKey`，
 * 编译不过。解析点见 `electron/credentials/resolve.ts` 的 `resolveRequestKey`。
 *
 * ⚠️ 字段是**明文**：密文串一旦被当密钥发出去，故障表现是 401 且极难排查 ——
 * 所以构造它只有 resolve 一条路，不要把盘上读到的原始值塞进来。
 */
export type ResolvedModelProfile = ModelProfile & { apiKey: string }

export interface LLMGenerateOptions {
  temperature: number
  maxTokens: number
  tools?: LLMToolDefinition[]
  /** 生成请求使用模型默认输出时，允许将它收紧到当前输入能剩下的窗口。 */
  allowOutputReduction?: boolean
  /** 额外的试验额度，使用同一份真实协议输入和用量校准。 */
  maxSerializedInputTokens?: number
  responseFormat?: { type: string }
  thinking?: boolean
  /** Prompt 缓存键（相同键的请求共享静态前缀缓存，节省 50% 输入费用） */
  cacheKey?: string
}

/** 模型端点回报的用量。promptTokens 包含缓存读取及写入占用的输入。 */
export interface LLMUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** 命中缓存的输入是 promptTokens 的子集。厂商未提供时可省略或返回 0。 */
  cachedTokens?: number
}

export interface LLMStreamOptions extends LLMGenerateOptions {
  /** 后台试验只预留一次调用，禁止重试或重定向。 */
  singleAttempt?: true
  signal: AbortSignal
  onChunk: (chunk: string) => void
  onDone: (fullText: string, usage?: LLMUsage, toolCalls?: LLMToolCall[]) => void
  onError: (error: string, code?: LLMFailureCode) => void
  /** 实时 Token 用量回调（流式传输中可用时触发） */
  onTokenUsage?: (usage: LLMUsage) => void
}

export interface LLMResponse {
  success: boolean
  content: string
  usage?: LLMUsage
  toolCalls?: LLMToolCall[]
  error?: string
  code?: LLMFailureCode
}

export interface ILLMProvider {
  /** 非流式生成 */
  generate(
    model: ResolvedModelProfile,
    messages: ProviderInputMessage[],
    opts: LLMGenerateOptions
  ): Promise<LLMResponse>

  /** 流式生成 */
  generateStream(
    model: ResolvedModelProfile,
    messages: ProviderInputMessage[],
    opts: LLMStreamOptions
  ): Promise<void>

  /**
   * 列出该凭据下可用的模型（「获取可用模型」用，2026-09-25；2026-09-28 起带容量规格）。
   *
   * ⚠️ 只收**凭据**而不是整个 `ModelProfile`：列模型发生在「账户已填、模型还没勾选」的时刻，
   * 那时根本没有模型可传 —— 传 profile 就得伪造一个假的。
   *
   * 失败时 **throw**（由调用方转成用户可读错误）—— 中转/自建服务未必实现该端点，
   * 拿到 404/空列表属预期情况，不是异常。
   */
  listModels(credentials: { baseUrl: string; apiKey: string }): Promise<LLMModelCandidate[]>
}

/**
 * 错误契约（2026-09-28 加协议前码化，源自 deepseek-harness 的教训）：
 * HTTP 可重试错误携带 `status`，网络异常沿用重试器的既有判定。
 * 本地预算拒绝经 `code` 传到调用方，按当前请求内容决定是否重新规划。
 */
