import type { RuntimeEvent } from '../../core'
import type { AgentRuntimePorts } from './runtime-ports'
/**
 * Threadwren Agent Tool 注册表
 *
 * 统一管理所有 Agent 可调用的工具（内置 Tool / MCP Tool / Skill Tool）。
 * 参考 Claude Code 的 Tool 系统设计，但针对小说创作场景做了精简。
 *
 * 设计要点：
 * 1. 统一的 AgentTool 接口 — 无论来源，Agent Engine 只看到这一个接口
 * 2. requiresConfirmation 字段控制安全性 — 只读工具自动执行，写入工具需用户确认
 * 3. source 字段标识来源 — 方便 UI 渲染不同的视觉标记
 */

import { t } from '../../shared/locale'
import type { ToolExecutionPolicy } from '../../core'
import { MAX_PARALLEL_READ_TOOLS } from './tool-scheduling'

// ===== JSON Schema 简化类型 =====

/** 简化的 JSON Schema 描述（用于 Tool 参数定义） */
export interface ToolInputSchema {
  type: 'object'
  properties: Record<string, {
    type: string
    description: string
    enum?: string[]
    default?: unknown
  }>
  required?: string[]
}

// ===== Tool 执行结果 =====

/** Tool 执行结果 */
export interface ToolResult {
  /** 是否执行成功 */
  success: boolean
  /** 文本结果（注入回 Agent 的对话上下文） */
  content: string
  /** 执行产物列表（可选） */
  artifacts?: RuntimeEvent[]
  /** 错误信息（失败时） */
  error?: string
}

// ===== Tool 定义 =====

/** Tool 来源分类 */
export type ToolSource = 'builtin' | 'mcp' | 'skill'

/** Agent Tool 接口 — 所有种类的 Tool 都实现此接口 */
export interface AgentTool extends ToolExecutionPolicy {
  /** 唯一标识符（MCP Tool 使用 mcp__serverId__toolName 命名空间） */
  name: string
  /** Tool 用途描述（Agent 凭此决定何时调用） */
  description: string
  /** 来源分类 — 影响 UI 渲染风格 */
  source: ToolSource
  /** 参数 JSON Schema */
  inputSchema: ToolInputSchema
  /**
   * 工具级执行超时覆盖（C 档第二轮）：缺省 = 引擎全局 `TOOL_TIMEOUT_MS`（30s）。
   * 长耗时工具必须自己声明 —— 否则会在 30s 处被腰斩，而调用方（模型）只看到「超时」，
   * 拿不到本应返回的结果（`task` 派子 agent 就是这么被切的）。
   */
  timeoutMs?: number
  /** 执行函数 */
  execute: (args: Record<string, unknown>, runtime?: AgentRuntimePorts) => Promise<ToolResult>
  /** 可选的用户友好名称（UI 显示用，比 name 更可读） */
  userFacingName?: string
}

// ===== Tool 注册表 =====

/**
 * Tool 注册表 — 管理所有可用 Tool 的中央注册中心
 *
 * 支持：
 * - 注册/注销 Tool（支持动态注册 MCP Tool）
 * - 按名称查找 Tool
 * - 列出所有可用 Tool
 * - 生成 Tool 描述（注入系统提示词）
 */
class ToolRegistryImpl {
  private tools: Map<string, AgentTool> = new Map()

  /** 注册一个 Tool */
  register(tool: AgentTool): void {
    if (this.tools.has(tool.name)) {
      console.warn(`[ToolRegistry] Tool "${tool.name}" 已注册，将被覆盖`)
    }
    this.tools.set(tool.name, tool)
  }

  /** 批量注册 Tool */
  registerAll(tools: AgentTool[]): void {
    for (const tool of tools) {
      this.register(tool)
    }
  }

  /** 注销一个 Tool */
  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  /** 注销某个来源的所有 Tool（例如 MCP 断开连接时） */
  unregisterBySource(source: ToolSource): number {
    let count = 0
    for (const [name, tool] of this.tools) {
      if (tool.source === source) {
        this.tools.delete(name)
        count++
      }
    }
    return count
  }

  /** 按名称查找 Tool */
  get(name: string): AgentTool | undefined {
    return this.tools.get(name)
  }

  /** 列出所有已注册的 Tool */
  listAll(): AgentTool[] {
    return Array.from(this.tools.values())
  }

  /** 按来源列出 Tool */
  listBySource(source: ToolSource): AgentTool[] {
    return this.listAll().filter(t => t.source === source)
  }

  /** 获取已注册 Tool 数量 */
  get size(): number {
    return this.tools.size
  }

  /**
   * 生成所有 Tool 的系统提示词描述
   *
   * 格式：
   * ```
   * ## 可用工具
   * 当你需要获取项目数据或执行操作时，使用以下格式调用工具：
   * <tool_call>
   * {"name": "tool_name", "arguments": {"key": "value"}}
   * </tool_call>
   *
   * ### read_file
   * 读取项目内的文件内容
   * 参数：
   * - file_path (string, 必填): 相对于项目根目录的文件路径
   * ```
   */
  generateToolPrompt(tools: AgentTool[] = this.listAll(), parallel = MAX_PARALLEL_READ_TOOLS): string {
    if (tools.length === 0) return ''

    // `{maxParallel}` = 同一步内只读工具批内并发上限（唯一来源 tool-scheduling.ts）
    const systemBody = t('engine.toolSystemBody').replace('{maxParallel}', String(parallel))
    let prompt = `${t('engine.toolSystemTitle')}\n\n${systemBody}\n\n`
    for (const tool of tools) {
      const displayName = tool.userFacingName ?? tool.name
      const sourceTag = tool.source === 'mcp' ? ' [MCP]' : tool.source === 'skill' ? ' [Skill]' : ''
      const confirmTag = tool.requiresConfirmation ? t('engine.toolConfirmTag') : ''

      prompt += `#### ${displayName}${sourceTag}${confirmTag}\n`
      prompt += `${tool.description}\n`

      // 生成参数说明
      const { properties, required = [] } = tool.inputSchema
      if (Object.keys(properties).length > 0) {
        prompt += `${t('engine.toolParamHeader')}\n`
        for (const [key, schema] of Object.entries(properties)) {
          const isRequired = required.includes(key)
          const reqTag = isRequired ? t('engine.toolRequired') : t('engine.toolOptional')
          let paramDesc = `- ${key} (${schema.type}, ${reqTag}): ${schema.description}`
          if (schema.enum) {
            paramDesc += t('engine.toolEnumValues').replace('{values}', schema.enum.join(', '))
          }
          if (schema.default !== undefined) {
            paramDesc += t('engine.toolDefault').replace('{value}', JSON.stringify(schema.default))
          }
          prompt += paramDesc + '\n'
        }
      }
      prompt += '\n'
    }

    return prompt
  }

  /** 清空所有 Tool（用于重置状态） */
  clear(): void {
    this.tools.clear()
  }
}

export function createToolRegistry(tools: readonly AgentTool[] = []) {
  const registry = new ToolRegistryImpl()
  registry.registerAll([...tools])
  return registry
}

/** 应用组合层的工具目录。 */
export const toolRegistry = createToolRegistry()

// ===== 工具函数：创建 Tool 的便捷方法 =====

/**
 * buildAgentTool — 创建 Agent Tool 的便捷方法（参考 Claude Code 的 buildTool）
 *
 * 提供合理的默认值，减少样板代码。
 */
export function buildAgentTool(
  def: Omit<AgentTool, 'isReadOnly' | 'isConcurrencySafe' | 'isDestructive'>
    & Partial<Pick<AgentTool, 'isReadOnly' | 'isConcurrencySafe' | 'isDestructive'>>
): AgentTool {
  const isDestructive = def.isDestructive ?? false
  const requiresConfirmation = def.requiresConfirmation || isDestructive
  const isReadOnly = !isDestructive && (def.isReadOnly ?? !requiresConfirmation)
  return {
    ...def,
    isDestructive,
    requiresConfirmation,
    isReadOnly,
    isConcurrencySafe: isReadOnly && !requiresConfirmation
      && (def.isConcurrencySafe ?? def.source === 'builtin'),
  }
}
