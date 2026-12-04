import type { PluginVersionLock } from '@shared/contracts'
import {
  createPluginStateCoordinator,
  type PluginStateCoordinator,
  type PluginStateStore
} from './plugin-state'

export interface PluginUpdatePolicy {
  getLocks(instanceId: string): Promise<Record<string, PluginVersionLock>>
  /** 设置或解除版本锁定，不联网；持久化失败透传，不能假报策略已生效。 */
  setLocked(instanceId: string, name: string, version: string | null): Promise<void>
}

export function createPluginUpdatePolicy(
  store: PluginStateStore | PluginStateCoordinator
): PluginUpdatePolicy {
  const coordinator = createPluginStateCoordinator(store)
  return {
    async getLocks(instanceId) {
      return (await coordinator.read(instanceId)).versionLocks
    },
    async setLocked(instanceId, name, version) {
      await coordinator.update(instanceId, (state) => {
        const existing = Object.hasOwn(state.versionLocks, name)
          ? state.versionLocks[name]
          : undefined
        const versionLocks = {
          ...state.versionLocks,
          ...(version === null
            ? {}
            : {
                [name]:
                  existing?.version === version
                    ? existing
                    : { version, lockedAt: new Date().toISOString() }
              })
        }
        if (version === null) delete versionLocks[name]
        const updates = { ...state.updates }
        delete updates[name]
        return { ...state, versionLocks, updates }
      })
    }
  }
}
