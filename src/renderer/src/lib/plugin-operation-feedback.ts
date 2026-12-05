import type { PluginOperationSnapshot } from '@shared/contracts'
import type { AckStorage } from './auto-disabled-ack'

const ACK_KEY = 'hub-plugin-operation-feedback'
/** 每实例留 100 个 ID，覆盖主进程最近 20 条回执；窗口最多缓存 100 个实例。 */
const ACK_LIMIT = 100
const INSTANCE_CACHE_LIMIT = 100
const keyOf = (instanceId: string, operationId: string): string =>
  JSON.stringify([instanceId, operationId])

/** 只保存已反馈的操作 ID；在飞反馈权只驻留本窗口，重载后由观察器接管。 */
export function createPluginOperationFeedback(storage: () => AckStorage | null) {
  const acknowledged = new Map<string, string[]>()
  const owners = new Map<string, object>()
  const notifying = new Set<string>()
  const storageKey = (instanceId: string): string => `${ACK_KEY}:${encodeURIComponent(instanceId)}`
  const read = (instanceId: string): string[] => {
    try {
      const value: unknown = JSON.parse(storage()?.getItem(storageKey(instanceId)) ?? '[]')
      return Array.isArray(value)
        ? value.slice(-ACK_LIMIT).filter((id): id is string => typeof id === 'string' && id !== '')
        : []
    } catch {
      return []
    }
  }
  const acknowledge = (instanceId: string, operationId: string): void => {
    const cached = new Set(acknowledged.get(instanceId))
    cached.delete(operationId)
    cached.add(operationId)
    acknowledged.delete(instanceId)
    acknowledged.set(instanceId, [...cached].slice(-ACK_LIMIT))
    if (acknowledged.size > INSTANCE_CACHE_LIMIT)
      acknowledged.delete(acknowledged.keys().next().value!)
    try {
      const ids = new Set(read(instanceId))
      ids.delete(operationId)
      ids.add(operationId)
      storage()?.setItem(storageKey(instanceId), JSON.stringify([...ids].slice(-ACK_LIMIT)))
    } catch {
      // 存储不可用时本窗口仍去重；下次重载宁可再提示，不丢失失败反馈。
    }
  }
  return {
    acknowledge,
    /** IPC 提交前占有反馈权，原发起方完成反馈后才释放，避免观察器抢先通知。 */
    begin(instanceId: string, operationId: string): () => void {
      const key = keyOf(instanceId, operationId)
      const owner = {}
      owners.set(key, owner)
      return () => {
        if (owners.get(key) === owner) owners.delete(key)
      }
    },
    recover(
      instanceId: string,
      operations: PluginOperationSnapshot[],
      notify: (operation: PluginOperationSnapshot) => void
    ): void {
      const saved = new Set(read(instanceId))
      const cached = new Set(acknowledged.get(instanceId))
      let notificationError: Error | undefined
      for (const operation of operations) {
        if (operation.instanceId !== instanceId || operation.phase !== 'error') continue
        const key = keyOf(instanceId, operation.operationId)
        if (
          owners.has(key) ||
          notifying.has(key) ||
          cached.has(operation.operationId) ||
          saved.has(operation.operationId)
        )
          continue
        notifying.add(key)
        try {
          notify(operation)
          acknowledge(instanceId, operation.operationId)
          cached.add(operation.operationId)
        } catch (error) {
          notificationError ??= error instanceof Error ? error : new Error(String(error))
        } finally {
          notifying.delete(key)
        }
      }
      if (notificationError) throw notificationError
    }
  }
}

export const pluginOperationFeedback = createPluginOperationFeedback(() => window.localStorage)
