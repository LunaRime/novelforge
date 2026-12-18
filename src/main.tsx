import { installRendererAgentPorts } from './services/agent-adapters/renderer-agent-ports'
import React from 'react'
import ReactDOM from 'react-dom/client'
import FirstLaunch from './components/pages/FirstLaunch'
import App from './App'
import './index.css'
import { useEditorStore } from './stores/editor-store'
import { useCharacterStore } from './stores/character-store'
import { useAgentStore } from './stores/agent-store'
import { installRendererErrorCapture, renderLog } from './services/render-logger'
import { t, getCurrentLocale } from './shared/locale'
import { ipc } from './services/ipc-client'

installRendererAgentPorts()

// 渲染进程全局错误捕获 → ERROR 落盘（必须先注册，确保早期错误也被记录）
installRendererErrorCapture()

// 恢复 Agent 会话归档（~/.novelforge/agent-archive）——CCR 持久化层
useAgentStore.getState().restoreArchives().catch(() => {})

// 窗口标题不在这里写：React 挂载前由 index.html 静态 title + public/theme-init.js 兜底，
// 挂载后由 App 的 effect 统一写（含当前项目名）—— 唯一写入口见 src/lib/window-title.ts

// 启动时同步 UI 语言到主进程（#26）：主进程 t() 模块初始化读不到渲染进程 localStorage，
// 恒回退 zh-CN；此前仅 switchLocale()（用户手动切语言）才同步——重启应用后主进程
// 对话框/错误文案保持中文，直到用户再切一次语言。此处启动即同步一次。
document.documentElement.lang = getCurrentLocale()
ipc.invoke('config:set-locale', getCurrentLocale()).catch(() => {})

// ===== 启动计时：诊断初始化瓶颈 =====
const T0 = performance.now()
const T_HTML = window.__APP_HTML_READY as number | undefined
if (T_HTML) {
  const elapsed = (T0 - T_HTML).toFixed(0)
  console.log(`[Startup] HTML→JS 模块加载耗时: ${elapsed}ms`)
  renderLog('debug', 'Startup', t('log.render.startupHtmlLoad').replace('{ms}', elapsed))
}

declare global {
  interface Window {
    __APP_HTML_READY?: number
    __editorHasDirtyTabs?: () => boolean
    /** 隔离实例身份（CLI 注入；CDP 客户端用它确认没有连到外部 Chrome/另一实例） */
    __velaDevInstanceId?: string
    /** CLI/自动化远程打开开发者控制台 */
    __velaOpenDevConsole?: () => void
  }
}

// 必须在 React 挂载前写入：CLI 的 start/console-ui 会立即通过 CDP 读取该标记
const isolatedInstanceId = new URLSearchParams(window.location.search).get('instance')
if (isolatedInstanceId) window.__velaDevInstanceId = isolatedInstanceId

// 暴露给主进程的关闭前检查（主进程 window.on('close') 通过 executeJavaScript 调用）
// #34 块 D：纳入角色卡未保存编辑（此前只查编辑器 Tab——角色 dirty 从不传播，
// 关闭应用/切项目时未保存的角色设定静默丢失）
window.__editorHasDirtyTabs = () => {
  try {
    const hasDirtyTab = useEditorStore.getState().tabs.some(t => t.dirty)
    const hasDirtyCharacters = useCharacterStore.getState().dirty
    return hasDirtyTab || hasDirtyCharacters
  } catch {
    return false
  }
}

const T_RENDER = performance.now()
console.log(`[Startup] 开始渲染 App — 距入口加载: ${(T_RENDER - T0).toFixed(0)}ms`)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <FirstLaunch><App /></FirstLaunch>
  </React.StrictMode>,
)

if (import.meta.env.DEV) {
  void import('./lib/dev-text-overflow').then(({ startTextOverflowCheck }) => {
    const stop = startTextOverflowCheck(document.body)
    import.meta.hot?.dispose(stop)
  })
}
