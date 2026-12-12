import { join } from 'node:path'
import { pluginMessage } from './plugin-messages'
import { PluginUpdateRecoveryError } from './plugin-update-errors'
import type {
  LocalInstance,
  PluginInfo,
  PluginMutationResult,
  PluginRegistryOption,
  PluginSecurityReport
} from '@shared/contracts'
import { InstanceStoreError } from '../registry/instance-store'
import type { DshCommandEntry } from './plugin-dsh-entry'
import type { PluginOperationControl } from './plugin-operations'
import type { ProfileBundleStore } from './profile-bundles'
import type { PluginManifest } from './plugin-info'
import type { CommandResult } from './exec-file'
import type { PluginProfileLease } from './plugin-live-contracts'
import { rejectPluginLease } from './plugin-lease-guard'
import { createLivePluginExecutor } from './plugin-live-executor'
import {
  comparePluginVersions,
  evaluatePluginVersionCompatibility,
  pluginSemver
} from './plugin-version-compatibility'
import {
  ManagedPluginCommandError,
  PnpmProfileAdmissionError,
  assertPluginPnpmProfile,
  pluginCommandMutatesPackages,
  isManagedProfileQuarantined,
  waitManagedProfileSettled
} from './plugin-managed-command'

export interface PluginUpdateExecutorDeps {
  profileDir(instance: LocalInstance): string
  bundleStore: ProfileBundleStore
  readManifest(dir: string): PluginManifest | null
  listPlugins(instance: LocalInstance, locale: 'zh', entry: DshCommandEntry): Promise<PluginInfo[]>
  runPlugin(
    instance: LocalInstance,
    args: string[],
    entry: DshCommandEntry,
    registry?: PluginRegistryOption | null,
    options?: { signal?: AbortSignal }
  ): Promise<CommandResult>
  runManagedPlugin(
    instance: LocalInstance,
    args: string[],
    entry: DshCommandEntry,
    registry: PluginRegistryOption,
    options?: {
      signal?: AbortSignal
      ignoreScripts?: boolean
      expected?: { name: string; version: string }
    }
  ): Promise<CommandResult>
  supportsManagedProbe(instance: LocalInstance, entry: DshCommandEntry): Promise<boolean>
  prepareArtifact(input: {
    name: string
    version: string
    registry: PluginRegistryOption
    signal?: AbortSignal
  }): Promise<{ path: string; integrity: string; dispose(): Promise<void> }>
  guardSecurity(
    instance: LocalInstance,
    spec: string,
    registry: PluginRegistryOption,
    acknowledged: boolean
  ): Promise<PluginSecurityReport>
  assertUnlocked(instance: LocalInstance, name: string): Promise<void>
  assertContext(instance: LocalInstance, entry: DshCommandEntry): Promise<void>
  prepareRuntime(
    instance: LocalInstance,
    allowStop: boolean,
    onStopping: () => Promise<void>
  ): Promise<() => void>
  acquireProfile?(instance: LocalInstance): Promise<PluginProfileLease>
  assertPnpmProfile?(profileDir: string, entry: string): Promise<void>
  executeLive?: ReturnType<typeof createLivePluginExecutor>
  clearCheck(
    instance: LocalInstance,
    name: string,
    version: string,
    registry: PluginRegistryOption
  ): Promise<void>
  installedRegistry(
    instance: LocalInstance,
    name: string,
    entry: DshCommandEntry,
    fallback: PluginRegistryOption
  ): Promise<PluginRegistryOption>
}

interface UpdateRequest {
  instance: LocalInstance
  entry: DshCommandEntry
  name: string
  version: string
  registry: PluginRegistryOption
  previous: PluginInfo | null
  enable: boolean
  securityAcknowledged: boolean
  compatibilityAcknowledged: boolean
  /** 主进程排队授权的最终复核；不接受 renderer 提供的回调或执行选项。 */
  validateConfirmation?(integrity: string): Promise<void>
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** npm 操作的安全准备、运行中官方更新与离线切换；不以文件监听推断激活。 */
export function createPluginUpdateExecutor(deps: PluginUpdateExecutorDeps) {
  return async function execute(
    request: UpdateRequest,
    control: PluginOperationControl
  ): Promise<PluginMutationResult> {
    const { instance, entry, name, version, registry, previous } = request
    const spec = `${name}@${version}`
    const dir = deps.profileDir(instance)
    await deps.assertContext(instance, entry)
    control.checkCancelled()
    await deps.assertUnlocked(instance, name)
    if (!pluginSemver(version))
      throw new InstanceStoreError(
        'invalid-input',
        pluginMessage('main.plugin.update.exactVersion')
      )
    if (previous && (!pluginSemver(previous.version) || !previous.updateCheckable))
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.previousUnknown')
      )
    if (previous && comparePluginVersions(version, previous.version) < 0)
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.update.noDowngrade'))
    const before = await deps.bundleStore.read(dir)
    const wasEnabled = previous ? previous.enabled !== false : request.enable
    const index = before?.bundles.indexOf(name) ?? -1
    const oldRegistry = previous
      ? await deps.installedRegistry(instance, name, entry, registry)
      : registry
    const managed = await deps.supportsManagedProbe(instance, entry)
    if (!managed && !deps.acquireProfile) {
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.managedRequired')
      )
    }

    // 精确目标复核属于准备区，任何拒绝都不能卸载旧版本。
    const viewed = await deps.runPlugin(
      instance,
      ['view', spec, 'name', 'version', 'engines', 'peerDependencies', 'dsh', '--json'],
      entry,
      registry,
      { signal: control.signal }
    )
    const meta = object(JSON.parse(viewed.stdout || '{}'))
    const bundle = object(object(meta.dsh).bundle)
    if (
      meta.name !== name ||
      meta.version !== version ||
      typeof bundle.patch !== 'string' ||
      bundle.patch.trim() === ''
    )
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.targetMismatch')
      )
    const compatibility = evaluatePluginVersionCompatibility(meta, entry.version).compatible
    if (compatibility === null)
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.compatibilityUnknown')
      )
    if (!compatibility && !request.compatibilityAcknowledged)
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.compatibilityConfirm')
      )
    const security = await deps.guardSecurity(
      instance,
      spec,
      registry,
      request.securityAcknowledged
    )
    control.checkCancelled()
    const artifact = await deps.prepareArtifact({ name, version, registry, signal: control.signal })
    let release: (() => void) | null = null
    let profileLease: PluginProfileLease | null = null
    const command = async (
      args: string[],
      source: PluginRegistryOption,
      expected?: { name: string; version: string },
      prepare = false
    ) => {
      if (pluginCommandMutatesPackages(args, prepare)) {
        await profileLease?.assertCurrent()
        await assertPluginPnpmProfile(
          deps.assertPnpmProfile,
          profileLease?.profileDir ?? dir,
          entry.entry
        )
      }
      return deps.runManagedPlugin(instance, args, entry, source, {
        expected,
        ignoreScripts: prepare,
        ...(prepare ? { signal: control.signal } : {})
      })
    }
    const select = async (enabled: boolean) => {
      await deps.bundleStore.setEnabled(dir, name, enabled, index >= 0 ? index : undefined)
    }
    const verify = async (wanted: string): Promise<PluginInfo> => {
      const installed = (await deps.listPlugins(instance, 'zh', entry)).find(
        (item) => item.name === name
      )
      const manifest = deps.readManifest(join(dir, 'node_modules', ...name.split('/')))
      if (
        !installed ||
        installed.version !== wanted ||
        manifest?.name !== name ||
        manifest.version !== wanted ||
        !manifest.dsh?.bundle?.patch
      )
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.installedMismatch')
        )
      const checked = evaluatePluginVersionCompatibility(
        manifest as unknown as Record<string, unknown>,
        entry.version
      ).compatible
      if (
        checked === null ||
        (!checked && wanted === version && !request.compatibilityAcknowledged)
      )
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.installedIncompatible')
        )
      return installed
    }
    try {
      if (
        security.fingerprint !== null &&
        security.essentialComplete &&
        security.fingerprint !== artifact.integrity
      )
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.artifactMismatch')
        )
      // 包体来自已核验的受控临时资源；仅写 pnpm 缓存，不能在此执行安装脚本。
      if (managed) {
        await command(
          ['store', 'add', `file:${artifact.path}`, '--ignore-scripts'],
          registry,
          undefined,
          true
        )
        // 命名预热只准备可复用缓存，不证明全部传递依赖已经离线就绪。
        await command(['store', 'add', spec, '--ignore-scripts'], registry, undefined, true)
        if (previous)
          await command(
            ['store', 'add', `${name}@${previous.version}`, '--ignore-scripts'],
            oldRegistry,
            undefined,
            true
          )
      }
      control.checkCancelled()
      await deps.assertUnlocked(instance, name)
      await deps.assertContext(instance, entry)
      const current = (await deps.listPlugins(instance, 'zh', entry)).find(
        (item) => item.name === name
      )
      if (
        (previous &&
          (current?.version !== previous.version ||
            current.installSource !== previous.installSource)) ||
        (!previous && current)
      )
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.changedDuringPreparation')
        )
      if (deps.acquireProfile) {
        const lease = await deps.acquireProfile(instance)
        profileLease = lease
        release = lease.release
        await lease.assertCurrent()
        await assertPluginPnpmProfile(deps.assertPnpmProfile, lease.profileDir, entry.entry)
        if (lease.mode === 'live') {
          if (lease.version !== entry.version) {
            throw rejectPluginLease({
              reason: 'versionMismatch',
              check: 'live-version-mismatch',
              instanceId: instance.id,
              params: { running: lease.version, entry: entry.version },
              evidence: { running: lease.version, entry: entry.version }
            })
          }
          const result = await (
            deps.executeLive ??
            createLivePluginExecutor({ assertPnpmProfile: deps.assertPnpmProfile })
          )(
            {
              lease,
              entry: entry.entry,
              name,
              version,
              registry,
              oldRegistry,
              previous,
              enable: request.enable,
              incompatible: !compatibility,
              hasHostSide: Boolean(meta.dsh && object(meta.dsh).bundle),
              validateConfirmation: request.validateConfirmation
                ? () => request.validateConfirmation!(artifact.integrity)
                : undefined
            },
            control
          )
          try {
            await deps.clearCheck(instance, name, version, registry)
          } catch {
            return {
              ...result,
              refreshWarning:
                result.refreshWarning ?? pluginMessage('main.plugin.live.refreshFailed')
            }
          }
          return result
        }
      }
      if (!managed) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.managedRequired')
        )
      }
      await request.validateConfirmation?.(artifact.integrity)
      await control.closeCancellation()
      // 旧的注入接口只用于离线适配；不得授予停止运行实例的许可。
      release ??= await deps.prepareRuntime(instance, false, () =>
        control.setPhase('stopping', pluginMessage('main.plugin.phase.stopping'))
      )
      await assertPluginPnpmProfile(deps.assertPnpmProfile, dir, entry.entry)
      if (!compatibility)
        await deps.runPlugin(
          instance,
          ['allow-version', spec, '--dsh-version', entry.version, '--accept-risk'],
          entry
        )
      await select(false)
      try {
        if (previous) {
          await control.setPhase('removing', pluginMessage('main.plugin.phase.removing'))
          await command(['remove', name], oldRegistry)
        }
        await control.setPhase('installing', pluginMessage('main.plugin.phase.installing'))
        await command(['add', spec, '--save-exact'], registry, { name, version })
        await control.setPhase('validating', pluginMessage('main.plugin.phase.validating'))
        const installed = await verify(version)
        await deps.assertContext(instance, entry)
        await control.setPhase(
          'applying',
          pluginMessage(
            request.enable ? 'main.plugin.phase.enableNextStart' : 'main.plugin.phase.keepDisabled'
          )
        )
        await select(request.enable)
        await deps.clearCheck(instance, name, version, registry)
        return { hasHostSide: installed.hasHostSide, application: 'restart-required' }
      } catch (error) {
        if (error instanceof PnpmProfileAdmissionError) throw error
        if (error instanceof ManagedPluginCommandError && error.reason === 'managed-protocol')
          throw error
        const reason = error instanceof Error ? error.message : String(error)
        await control
          .setPhase(
            'restoring',
            pluginMessage(
              previous ? 'main.plugin.phase.restoring' : 'main.plugin.phase.undoInstall'
            )
          )
          .catch((error) => console.warn('[plugin] Could not persist recovery phase', error))
        try {
          await profileLease?.assertCurrent()
          await assertPluginPnpmProfile(
            deps.assertPnpmProfile,
            profileLease?.profileDir ?? dir,
            entry.entry
          )
          await select(false)
          if (previous) {
            await command(['add', `${name}@${previous.version}`, '--save-exact'], oldRegistry, {
              name,
              version: previous.version
            })
            await verify(previous.version)
            await select(wasEnabled)
          } else {
            await command(['remove', name], registry)
          }
        } catch (restoreError) {
          if (restoreError instanceof PnpmProfileAdmissionError) throw restoreError
          const restoreReason =
            restoreError instanceof Error ? restoreError.message : String(restoreError)
          throw new PluginUpdateRecoveryError(
            pluginMessage('main.plugin.update.restoreFailed', { reason, restoreReason })
          )
        }
        throw new InstanceStoreError(
          'invalid-state',
          previous
            ? pluginMessage('main.plugin.update.restored', { version: previous.version, reason })
            : pluginMessage('main.plugin.update.installUndone', { reason })
        )
      }
    } finally {
      const cleanup = async () => {
        try {
          await artifact.dispose()
        } catch (error) {
          console.warn('[plugin] Could not dispose prepared artifact', error)
        } finally {
          release?.()
        }
      }
      if (isManagedProfileQuarantined(dir)) void waitManagedProfileSettled(dir).then(cleanup)
      else await cleanup()
    }
  }
}
