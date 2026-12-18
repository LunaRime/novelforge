import { ensureConfigHome, APP_CONFIG_HOME } from './utils/config-utils'
import { logger } from './utils/logger'
import { t } from '../src/shared/locale'

import { registerConfigController } from './controllers/config-controller'
import { registerProjectController } from './controllers/project-controller'
import { registerFileProjectEditorController } from './controllers/file-project-editor-controller'
import { registerFSController } from './controllers/fs-controller'
import { registerLLMController } from './controllers/llm-controller'
import { registerLearningExperimentController } from './controllers/learning-experiment-controller'
// 模型管理 v3 T1：凭据层三通道（credential:describe/set/unset）——紧邻 LLM 控制器注册，
// 它服务的就是 LLM 账户的密钥（当前尚无渲染层调用方，调用方在 T6）
import { registerCredentialController } from './controllers/credential-controller'
import { registerDatabaseController } from './controllers/db-controller'
import { registerKBController } from './controllers/kb-controller'
import { registerLocalEmbeddingController } from './controllers/local-embedding-controller'
import { registerImportController } from './controllers/import-controller'
import { registerEmbeddingController } from './controllers/embedding-controller'
import { registerUpdateController } from './controllers/update-controller'
import { registerExportController } from './controllers/export-controller'
import { registerSkillController } from './controllers/skill-controller'
import { registerDevController } from './controllers/dev-controller'

import { registerBrowserController } from './controllers/browser-controller'
import { registerReportController } from './controllers/report-controller'
import { registerTemplatesController } from './controllers/templates-controller'
import { registerHealthCheckIPC } from './controllers/health-check'
import { registerMemoryController } from './controllers/memory-controller'
import { registerStoryMemoryController } from './controllers/story-memory-controller'
import { registerArtworkController } from './controllers/artwork-controller'
import { registerSubmissionController } from './controllers/publication-submit-controller'
import { registerPullController } from './controllers/publication-pull-controller'
import { registerSiteController } from './controllers/publication-sites-controller'
import { registerTavernController } from './controllers/tavern-controller'
import { registerEvidenceController } from './controllers/evidence-controller'
import { registerStylesController } from './controllers/styles-controller'
// L4：MCP 桥此前由 main.ts 单独注册（第二入口），使 11 个 mcp: 通道绕过收口策略表；
// 现并入本函数，`registerIPCHandlers()` 成为**唯一**的 IPC 注册入口。
import { registerMCPHandlers } from './mcp/mcp-ipc-bridge'

/**
 * 注册所有 IPC 通道 — 在主进程启动时调用
 * (采用多控制器路由模式，解耦各个模块的庞大逻辑)
 */
export function registerIPCHandlers(refreshMenu: () => void) {
  // 确保全局配置目录结构存在
  ensureConfigHome()

  // 挂载控制器路由
  registerConfigController(refreshMenu)
  registerProjectController()
  registerFileProjectEditorController()
  registerFSController()
  registerLLMController()
  registerLearningExperimentController()
  registerCredentialController() // 模型管理 v3 T1：密钥本体（describe/set/unset）
  registerDatabaseController()
  registerKBController()
  registerLocalEmbeddingController()
  registerImportController()
  registerEmbeddingController()
  registerUpdateController()
  registerExportController()
  registerSkillController()
  registerDevController()
  if (__DEV_CONSOLE__) {
    void import('./controllers/console-controller').then(m => m.registerConsoleController())
    void import('./dev/instance-controller').then(m => m.registerInstanceController())
  }
  registerBrowserController()
  registerReportController()
  registerTemplatesController()
  registerHealthCheckIPC()
  registerMemoryController()
  registerStoryMemoryController()
  registerTavernController()
  registerSiteController()
  registerPullController()
  registerSubmissionController()
  registerArtworkController()
  registerEvidenceController()
  registerStylesController()
  // L4：MCP 桥（11 个 mcp: 通道）——并入唯一入口，不再由 main.ts 单独注册
  registerMCPHandlers()

  logger.info('IPC', t('log.ipc.allControllersRegistered').replace('{path}', APP_CONFIG_HOME))
}
