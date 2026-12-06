import type { PluginOperationSnapshot } from '@shared/contracts'

/** 会话内按操作去重阶段变化；组件重挂载不重复追加当前阶段。 */
export function createPluginOperationActivityTracker() {
  const signatures = new Map<string, string>()
  return {
    observe(operation: PluginOperationSnapshot, notify: () => void): void {
      const key = JSON.stringify([operation.instanceId, operation.operationId])
      const signature = JSON.stringify([operation.phase, operation.detail])
      if (signatures.get(key) === signature) return
      notify()
      signatures.delete(key)
      signatures.set(key, signature)
      while (signatures.size > 512) signatures.delete(signatures.keys().next().value!)
    }
  }
}

export const pluginOperationActivity = createPluginOperationActivityTracker()
