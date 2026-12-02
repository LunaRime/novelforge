let prepareSessions: () => Promise<boolean> = async () => true

/** 文件项目控制器在启动时登记检查器，更新控制器据此等待保留库恢复完成。 */
export function registerFileProjectUpdateReadiness(prepare: () => Promise<boolean>): void {
  prepareSessions = prepare
}

export function prepareFileProjectForUpdate(): Promise<boolean> {
  return prepareSessions()
}
