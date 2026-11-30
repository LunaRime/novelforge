import { startWorkflow as executeStartWorkflow, WorkflowValidationError, WorkflowStartError, type WorkflowStartRequest } from '../../core'
import { createWorkflowStartPort, type WorkflowAdapterOptions } from './workflow-starter'
import { t } from '../../shared/locale'
import { useProjectStore } from '../../stores/project-store'
import { useWorkflowStore } from '../../stores/workflow-store'

export { WorkflowStartError }
export type { WorkflowStartRequest }
export type WorkflowStartOptions = Pick<WorkflowAdapterOptions, 'onGenerated' | 'confirmBlueprintWarning' | 'isCallerCurrent'>
  & { turnId?: string }

async function writingOperationId(project: { id: string; path: string }, turnId: string | undefined, request: WorkflowStartRequest) {
  if (!turnId) return undefined
  const bytes = new TextEncoder().encode(JSON.stringify([project.id, project.path, turnId, request]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  // 保持现有工作流文件路径对 ID 的字符约束。
  return [...digest].slice(0, 20).map(value => value.toString(16).padStart(2, '0')).join('')
}

/** Shared application entry for UI, tools and intent routing. */
export async function startWorkflow(request: WorkflowStartRequest, options: WorkflowStartOptions = {}) {
  const project = useProjectStore.getState().currentProject
  if (!project) throw new WorkflowStartError('ERR_GUARD', t('error.noProject'))
  const identity = { id: project.id, path: project.path }
  if ('projectPath' in request && request.projectPath !== identity.path) throw new WorkflowStartError('ERR_GUARD', t('error.noProject'))
  const session = useProjectStore.getState().projectSession
  let projectChanged = false
  const unsubscribe = useProjectStore.subscribe(state => {
    const current = state.currentProject
    if (!current || current.id !== identity.id || current.path !== identity.path || state.projectSession !== session) projectChanged = true
  })
  const assertProject = () => {
    const current = useProjectStore.getState().currentProject
    if (projectChanged || !current || current.id !== identity.id || current.path !== identity.path
      || useProjectStore.getState().projectSession !== session) {
      throw new WorkflowStartError('ERR_GUARD', t('error.noProject'))
    }
    if (options.isCallerCurrent && !options.isCallerCurrent()) {
      throw new WorkflowStartError('ERR_CANCELLED', t('error.requestCancelled'))
    }
  }
  // 先冻结请求；重试同一原始消息和动作使用同一个运行身份。
  const captured = structuredClone(request)
  try {
    const operationId = await writingOperationId(identity, options.turnId, captured)
    assertProject()
    if (operationId) {
      const { activeRuns, history } = useWorkflowStore.getState()
      const existing = [...activeRuns, ...history].find(run => run.id === operationId)
      if (existing) return { runId: existing.id, displayName: existing.title, chapterTag: '' }
    }
    const port = createWorkflowStartPort({ ...options, operationId, assertProject, source: { ...identity, session } })
    return await executeStartWorkflow(captured, {
      ...port,
      start: (definition, stepByStep) => {
        assertProject()
        return port.start(definition, stepByStep)
      },
    })
  } catch (error) {
    if (!(error instanceof WorkflowValidationError)) throw error
    const message = error.reason === 'range' ? t('tool.wfRangeInvalid')
      : error.reason === 'range-too-large' ? t('tool.wfRangeTooLarge').replace('{max}', '100')
      : error.reason === 'idea' ? t('tool.wfNeedIdea')
      : error.reason === 'draft' ? t('error.prereqNotMet')
      : t('tool.wfUnsupported').replace('{workflow}', request.workflow)
    throw new WorkflowStartError('ERR_GUARD', message)
  } finally {
    unsubscribe()
  }
}
