import type { PluginOperationSnapshot, PluginUpgradeQueueApproval } from '@shared/contracts'
import { securityHardBlocked, securityNeedsAcknowledgement } from '@shared/plugin-security'
import { isActivePluginOperation } from './use-plugin-operations'

/** Execution takes precedence over queued entries, whose order comes from the main process. */
export function pluginQueuePresentation(operations: PluginOperationSnapshot[]) {
  const active = operations.filter(isActivePluginOperation)
  const waiting = active
    .filter((operation) => operation.phase === 'queued' || operation.phase === 'paused')
    .sort((a, b) => (a.queuePosition ?? Infinity) - (b.queuePosition ?? Infinity))
  const running = active.filter((operation) => !waiting.includes(operation))
  const paused = waiting.filter((operation) => operation.phase === 'paused')
  return {
    primary: running[0] ?? waiting[0],
    ordered: [...running, ...waiting],
    waiting,
    paused,
    // 确认条件变化的那一项已退出队列，其余项可显式继续；隔离与关闭不放行。
    canResume:
      paused.length > 0 &&
      paused.every((operation) =>
        ['failure', 'confirmation-changed'].includes(operation.pauseReason?.code ?? '')
      )
  }
}

export function canQueuePluginUpgrade(input: {
  name: string
  hasCatalog: boolean
  profileBusy: boolean
  policyBusy: boolean
  locked: boolean
  operations: PluginOperationSnapshot[]
}): boolean {
  return (
    input.profileBusy &&
    input.hasCatalog &&
    !input.policyBusy &&
    !input.locked &&
    !input.operations.some(
      (operation) => operation.name === input.name && isActivePluginOperation(operation)
    )
  )
}

/** A queue approval cannot be submitted until each applicable risk is explicitly acknowledged. */
export function queueApprovalCanSubmit(
  approval: PluginUpgradeQueueApproval | null,
  securityAcknowledged: boolean,
  compatibilityAcknowledged: boolean
): boolean {
  return (
    approval !== null &&
    approval.plan.compatible !== null &&
    !securityHardBlocked(approval.report) &&
    (!securityNeedsAcknowledgement(approval.report) || securityAcknowledged) &&
    (approval.plan.compatible !== false || compatibilityAcknowledged)
  )
}
