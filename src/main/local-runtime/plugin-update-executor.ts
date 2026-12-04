import { join } from 'node:path'
import { pluginMessage } from './plugin-messages'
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
import {
  comparePluginVersions,
  evaluatePluginVersionCompatibility,
  pluginSemver
} from './plugin-version-compatibility'
import {
  ManagedPluginCommandError,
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
  allowStopInstance: boolean
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** npm 更新的准备、离线安全切换和恢复；不以文件监听或固定等待时间推断停止。 */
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
    if (!managed)
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.managedRequired')
      )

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
    const command = (
      args: string[],
      source: PluginRegistryOption,
      expected?: { name: string; version: string },
      prepare = false
    ) =>
      deps.runManagedPlugin(instance, args, entry, source, {
        expected,
        ignoreScripts: prepare,
        ...(prepare ? { signal: control.signal } : {})
      })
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
      await command(
        ['store', 'add', `file:${artifact.path}`, '--ignore-scripts'],
        registry,
        undefined,
        true
      )
      // pnpm 10 的 registry 索引与 file 索引不同，命名预热使后续安装复用目标缓存。
      await command(['store', 'add', spec, '--ignore-scripts'], registry, undefined, true)
      if (previous)
        await command(
          ['store', 'add', `${name}@${previous.version}`, '--ignore-scripts'],
          oldRegistry,
          undefined,
          true
        )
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
      // 此处取消窗口关闭；lease 验证进程树排空并阻止同 profile 的启动。
      await control.closeCancellation()
      release = await deps.prepareRuntime(instance, request.allowStopInstance, () =>
        control.setPhase('stopping', pluginMessage('main.plugin.phase.stopping'))
      )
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
          const restoreReason =
            restoreError instanceof Error ? restoreError.message : String(restoreError)
          throw new InstanceStoreError(
            'invalid-state',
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
