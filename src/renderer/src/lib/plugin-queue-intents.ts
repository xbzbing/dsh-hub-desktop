import type {
  PluginEnqueueUpgradeInput,
  PluginOperationSnapshot,
  PluginRegistryOption
} from '@shared/contracts'

export interface PluginQueueIntent {
  instanceId: string
  name: string
  version: string
  registry: PluginRegistryOption
  input: PluginEnqueueUpgradeInput
  state: 'pending' | 'unknown' | 'accepted'
}
const EMPTY: PluginQueueIntent[] = []

/** Session-only uncertain submissions prevent a second intent while their outcome is unknown. */
export function createPluginQueueIntents(limit = 100) {
  const intents = new Map<string, PluginQueueIntent>()
  const listeners = new Set<() => void>()
  let snapshots = new Map<string, PluginQueueIntent[]>()
  const keyOf = (instanceId: string, name: string): string => JSON.stringify([instanceId, name])
  const publish = (): void => {
    snapshots = new Map()
    for (const intent of intents.values()) {
      const list = snapshots.get(intent.instanceId) ?? []
      list.push(intent)
      snapshots.set(intent.instanceId, list)
    }
    listeners.forEach((listener) => listener())
  }
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    list: (instanceId: string): PluginQueueIntent[] => snapshots.get(instanceId) ?? EMPTY,
    get: (instanceId: string, name: string): PluginQueueIntent | undefined =>
      intents.get(keyOf(instanceId, name)),
    reserve(intent: PluginQueueIntent): boolean {
      const key = keyOf(intent.instanceId, intent.name)
      if (intents.has(key) || intents.size >= limit) return false
      intents.set(key, intent)
      publish()
      return true
    },
    update(instanceId: string, name: string, state: PluginQueueIntent['state']): void {
      const key = keyOf(instanceId, name)
      const intent = intents.get(key)
      if (intent) {
        intents.set(key, { ...intent, state })
        publish()
      }
    },
    release(instanceId: string, name: string): void {
      if (intents.delete(keyOf(instanceId, name))) publish()
    },
    observe(operations: PluginOperationSnapshot[]): void {
      let changed = false
      for (const operation of operations) {
        const key = keyOf(operation.instanceId, operation.name)
        if (intents.get(key)?.input.operationId === operation.operationId) {
          intents.delete(key)
          changed = true
        }
      }
      if (changed) publish()
    }
  }
}

export const pluginQueueIntents = createPluginQueueIntents()
