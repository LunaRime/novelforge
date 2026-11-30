import type { WorkflowContext, WorkflowStep } from '../../shared/workflow-types'
import { useProjectStore } from '../../stores/project-store'
import { ipc } from '../ipc-client'

type DraftStage = 'write' | 'repair' | 'self-review'

export async function workflowStepOperationId(context: WorkflowContext, step: Partial<WorkflowStep>, stage: DraftStage) {
  if (!context.runId || !step.id) return undefined
  const payload = new TextEncoder().encode(JSON.stringify([context.runId, step.id, stage]))
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 每个步骤只认自己的保存回执，不会读取同章并发产生的其它候选。 */
export async function workflowDraftReceipt(context: WorkflowContext, step: Partial<WorkflowStep>, stage: 'write' | 'repair') {
  const project = useProjectStore.getState().currentProject
  if (!project) return undefined
  const operationId = await workflowStepOperationId(context, step, stage)
  if (!operationId) return undefined
  const scope = { projectPath: project.path, writeToken: project.writeToken }
  const saved = await ipc.invoke('db:draft-creation-receipt', scope, operationId)
  return { saved, scope: { ...scope, operationId } }
}
