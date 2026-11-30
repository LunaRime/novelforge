let installPreparing = false
let onInterrupt: (() => void) | undefined

export function observeLearningInterrupt(interrupt: () => void): void {
  onInterrupt = interrupt
}

export function interruptPaidLearning(): void {
  onInterrupt?.()
}

export function setLearningInstallPreparing(preparing: boolean): void {
  installPreparing = preparing
  if (preparing) interruptPaidLearning()
}

export function isLearningInstallPreparing(): boolean {
  return installPreparing
}
