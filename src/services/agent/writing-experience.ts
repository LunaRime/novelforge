import { t } from '../../shared/locale'
import { ipc } from '../ipc-client'

/** 只取主进程复验过的适用写作偏好。当前任务及工具审批始终由原有入口控制。 */
export async function readWritingExperience(
  task: 'writing' | 'revision', projectPath: string | null, fileToken?: string,
): Promise<string> {
  try {
    const result = await ipc.invoke('experience:active', task, projectPath, fileToken)
    if (!result?.preferences?.length) return ''
    return t('learningP4.context').replace('{preferences}', () => JSON.stringify(result.preferences))
  } catch {
    return ''
  }
}
