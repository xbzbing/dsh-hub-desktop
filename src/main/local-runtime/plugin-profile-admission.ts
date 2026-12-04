import { basename, isAbsolute, relative } from 'node:path'
import type { LocalInstance } from '@shared/contracts'
import { InstanceStoreError } from '../registry/instance-store'
import type { PluginProfileLease } from './plugin-live-contracts'
import { pluginMessage } from './plugin-messages'
import { canonicalProfilePath } from './profile-path'

/** 共享空间离线操作还须排除同目标 profile 的外部 Host；运行中操作不走离线探测。 */
export async function acquirePluginMutationProfile(
  instance: LocalInstance,
  deps: {
    acquire(instance: LocalInstance): Promise<PluginProfileLease>
    sharedProfilesDir: string
    hasUnmanagedProfile(profile: string): Promise<boolean>
  }
): Promise<PluginProfileLease> {
  const lease = await deps.acquire(instance)
  try {
    if (lease.mode === 'offline') {
      const shared = canonicalProfilePath(deps.sharedProfilesDir)
      const withinShared = relative(shared, lease.profileDir)
      const resolvedShared = !withinShared.startsWith('..') && !isAbsolute(withinShared)
      if (instance.useDefaultSpace || resolvedShared) {
        const profiles = new Set([instance.profile ?? 'web'])
        if (resolvedShared) profiles.add(basename(lease.profileDir))
        for (const profile of profiles) {
          let outside: boolean
          try {
            outside = await deps.hasUnmanagedProfile(profile)
          } catch {
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.runtime.sharedUnknown')
            )
          }
          if (outside) {
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.runtime.sharedUnknown')
            )
          }
        }
      }
    }
    await lease.assertCurrent()
    return lease
  } catch (error) {
    lease.release()
    throw error
  }
}
