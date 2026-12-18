import { useEditorStore, type EditorTab } from '../stores/editor-store'
import { useProjectStore } from '../stores/project-store'
import { flushAgentArchivesForUpdate, hasUnsettledAgentUpdateWork, useAgentStore } from '../stores/agent-store'
import { prepareWorkflowCheckpointForUpdate, useWorkflowStore } from '../stores/workflow-store'
import { useCharacterStore } from '../stores/character-store'
import type { NovelConfig } from '../shared/ipc-channels'
import { hasUnsentAgentDraft } from '../components/panels/agent/agent-panel-session'
import { saveDraftContent } from './draft-index'
import { ipc } from './ipc-client'
import { renderLog } from './render-logger'

const localDirtyProbes = new Set<() => boolean>()

/** 组件内的未保存编辑也参与安装屏障，卸载时移除探针。 */
export function registerUpdateDirtyProbe(probe: () => boolean): () => void {
  localDirtyProbes.add(probe)
  return () => { localDirtyProbes.delete(probe) }
}

/** 只自动提交具有明确草稿 ID 和正文快照的 SQLite 页签。 */
function isFlushableDraft(tab: EditorTab): tab is EditorTab & { filePath: string; content: string } {
  if (tab.type !== 'chapter' || typeof tab.content !== 'string' || tab.inlineSession) return false
  const match = /^(?:vela|doc):\/\/draft\/([1-9]\d*)$/.exec(tab.filePath ?? '')
  return Boolean(match && Number.isSafeInteger(Number(match[1])))
}

/** 配置字段版本和作品会话在异步保存期间不得变化。 */
function projectStillCurrent(
  id: string, path: string, session: number, versions: Partial<Record<keyof NovelConfig, number>>,
): boolean {
  const state = useProjectStore.getState()
  const next = state.configFieldVersions
  return state.projectSession === session && state.currentProject?.id === id && state.currentProject.path === path &&
    Object.keys(next).length === Object.keys(versions).length &&
    (Object.keys(versions) as Array<keyof NovelConfig>).every(key => next[key] === versions[key])
}

/** 安装前把当前作品配置及可安全定位的未存草稿落盘；任何不确定状态都拒绝退出。 */
export async function flushUpdateWork(): Promise<'ready' | 'dirty'> {
  const state = useProjectStore.getState()
  const project = state.currentProject
  const dirtyTabs = useEditorStore.getState().tabs.filter(tab => tab.dirty || tab.inlineSession)
  if (dirtyTabs.some(tab => !isFlushableDraft(tab))) return 'dirty'

  const session = state.projectSession
  const versions = { ...state.configFieldVersions }
  try {
    if (!project) {
      if (dirtyTabs.length || !await flushAgentArchivesForUpdate() || !await prepareWorkflowCheckpointForUpdate()) return 'dirty'
      const current = useProjectStore.getState()
      return current.projectSession === session && !current.currentProject ? 'ready' : 'dirty'
    }
    // 配置面板直接修改作品 Store；即使页签没有 dirty 标记，也必须先提交当前配置。
    if (!await state.saveProject()) return 'dirty'
    if (!projectStillCurrent(project.id, project.path, session, versions)) return 'dirty'

    for (const tab of dirtyTabs) {
      if (!isFlushableDraft(tab)) return 'dirty'
      const current = useEditorStore.getState().tabs.find(item => item.id === tab.id)
      if (!current || current.inlineSession || current.content !== tab.content) return 'dirty'
      if (!current.dirty) continue
      await saveDraftContent(tab.filePath, tab.content, project.path)
      if (!projectStillCurrent(project.id, project.path, session, versions)) return 'dirty'
      const latest = useEditorStore.getState().tabs.find(item => item.id === tab.id)
      if (!latest || latest.inlineSession || latest.content !== tab.content) return 'dirty'
      useEditorStore.getState().markTabSaved(tab.id)
    }
    if (!await flushAgentArchivesForUpdate()) return 'dirty'
    if (!await prepareWorkflowCheckpointForUpdate()) return 'dirty'
    if (!projectStillCurrent(project.id, project.path, session, versions)) return 'dirty'
    return useEditorStore.getState().tabs.some(tab => tab.dirty || tab.inlineSession) ? 'dirty' : 'ready'
  } catch (error) {
    renderLog('error', 'Save:Update', String(error))
    return 'dirty'
  }
}

/** 多窗口安装屏障的当前窗口参与者；返回清理函数供卸载时释放输入锁。 */
export function registerRendererUpdatePreparation(): () => void {
  let previousInert: boolean | null = null
  let preparing = false
  let prepared = false
  let generation = 0
  let preparedConversations: ReturnType<typeof useAgentStore.getState>['conversations'] | null = null
  let preparedLedgers: ReturnType<typeof useAgentStore.getState>['ledgerSessions'] | null = null
  let preparedWorkflowHistory: ReturnType<typeof useWorkflowStore.getState>['history'] | null = null

  const release = () => {
    generation++
    preparing = false
    prepared = false
    preparedConversations = null
    preparedLedgers = null
    preparedWorkflowHistory = null
    if (previousInert !== null) {
      document.body.inert = previousInert
      previousInert = null
    }
    ipc.releaseUpdateWrites()
  }
  const pending = (): 'dirty' | 'busy' | null => {
    if (hasUnsentAgentDraft() || useEditorStore.getState().tabs.some(tab => Boolean(tab.inlineSession)) ||
      useCharacterStore.getState().dirty || [...localDirtyProbes].some(probe => probe())) return 'dirty'
    const agent = useAgentStore.getState()
    if (hasUnsettledAgentUpdateWork() || agent.pendingToolApproval || agent.pendingSubAgentConfirmation ||
      useWorkflowStore.getState().activeRuns.length > 0 || useProjectStore.getState().loading ||
      useCharacterStore.getState().saving ||
      document.querySelector('[role="dialog"]')) return 'busy'
    return null
  }
  const respond = (requestId: string, readiness: 'ready' | 'dirty' | 'busy') => {
    ipc.send('update:prepare-response', { requestId, readiness })
  }

  const stopRequest = ipc.on('update:prepare-request', ({ requestId }) => {
    if (preparing) return respond(requestId, 'busy')
    const blocked = pending()
    const agent = useAgentStore.getState()
    const changedAfterFlush = prepared && (agent.conversations !== preparedConversations || agent.ledgerSessions !== preparedLedgers ||
      useWorkflowStore.getState().history !== preparedWorkflowHistory)
    if (blocked || (prepared && (changedAfterFlush || useEditorStore.getState().tabs.some(tab => tab.dirty)))) {
      if (prepared) release()
      return respond(requestId, blocked ?? 'dirty')
    }
    if (prepared) {
      // 安装包复制复验后的二次询问不得在冻结期重新发起保存。
      const readiness = ipc.freezeUpdateWrites() ? 'ready' : 'busy'
      if (readiness !== 'ready') release()
      return respond(requestId, readiness)
    }

    preparing = true
    const requestGeneration = ++generation
    // 异步存稿开始前锁住用户输入；保存失败或安装取消均恢复原状态。
    if (previousInert === null) {
      previousInert = document.body.inert
      document.body.inert = true
    }
    // 用户输入已锁定；先等既有 IPC 写入真实结束，再落盘本窗口的草稿。
    void ipc.waitForUpdateWrites(10_000).then(async settled => {
      if (requestGeneration !== generation) return null
      return settled ? flushUpdateWork() : 'busy' as const
    }).then(flushed => {
      if (requestGeneration !== generation || flushed === null) return
      const blocked = pending()
      const dirty = flushed === 'dirty' || useEditorStore.getState().tabs.some(tab => tab.dirty || tab.inlineSession)
      const readiness = dirty ? 'dirty' : flushed === 'busy' ? 'busy'
        : blocked ?? (ipc.freezeUpdateWrites() ? 'ready' : 'busy')
      if (readiness === 'ready') {
        prepared = true
        const agent = useAgentStore.getState()
        preparedConversations = agent.conversations
        preparedLedgers = agent.ledgerSessions
        preparedWorkflowHistory = useWorkflowStore.getState().history
      }
      else release()
      respond(requestId, readiness)
    }).catch(error => {
      if (requestGeneration !== generation) return
      renderLog('error', 'Save:Update', String(error))
      release()
      respond(requestId, 'dirty')
    }).finally(() => { if (requestGeneration === generation) preparing = false })
  })
  const stopFinish = ipc.on('update:prepare-finished', release)
  return () => { stopRequest(); stopFinish(); release() }
}
