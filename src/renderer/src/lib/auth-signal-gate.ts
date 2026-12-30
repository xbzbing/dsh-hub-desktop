/**
 * 用户主动关闭认证面板后，暂停同一实例的后台认证信号自动弹窗，
 * 直到用户显式重新打开或该实例认证恢复 connected。
 */
export interface AuthSignalGate {
  dismiss(instanceId: string): void
  shouldOpen(instanceId: string): boolean
  clear(instanceId: string): void
}

export function createAuthSignalGate(): AuthSignalGate {
  const dismissed = new Set<string>()
  return {
    dismiss(instanceId) {
      dismissed.add(instanceId)
    },
    shouldOpen(instanceId) {
      return !dismissed.has(instanceId)
    },
    clear(instanceId) {
      dismissed.delete(instanceId)
    }
  }
}
