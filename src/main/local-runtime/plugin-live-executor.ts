import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { redactLine, redactSecret } from '@shared/redact'
import type { PluginInfo, PluginMutationResult, PluginRegistryOption } from '@shared/contracts'
import { PLUGIN_NAME_SCHEMA } from '@shared/contracts'
import { pluginRegistryUrl } from '@shared/settings'
import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'
import { rejectPluginLease } from './plugin-lease-guard'
import { PluginUpdateRecoveryError } from './plugin-update-errors'
import type { PluginOperationControl } from './plugin-operations'
import type { PluginProfileLease } from './plugin-live-contracts'
import {
  createLivePluginClient,
  LivePluginRpcError,
  type LivePluginClient,
  type LivePluginMethod
} from './plugin-live-client'
import {
  assertPluginPnpmProfile,
  beginLivePluginMutation,
  ManagedPluginCommandError
} from './plugin-managed-command'

const changeSchema = z.object({
  changed: z.boolean(),
  application: z.enum(['applied', 'restart-required', 'overridden', 'failed', 'cancelled']),
  stage: z.enum(['install', 'enable', 'remove']),
  target: z.string().max(2048),
  version: z.string().max(256).optional(),
  bundle: PLUGIN_NAME_SCHEMA.optional(),
  enabled: z.boolean().optional(),
  error: z.object({ code: z.string().max(128), diagnostic: z.string().optional() }).optional(),
  pendingBuilds: z.array(z.string().max(256)).max(256).optional()
})
const updateSchema = z.object({
  from: z.string().max(256),
  to: z.string().max(256),
  step: z.enum(['check', 'remove', 'install']),
  result: changeSchema,
  restore: changeSchema.optional()
})
const inventorySchema = z
  .array(
    z.object({
      name: PLUGIN_NAME_SCHEMA,
      version: z.string().max(256).optional(),
      installed: z.boolean(),
      enabled: z.boolean()
    })
  )
  .max(4096)
type Change = z.infer<typeof changeSchema>
type Inventory = z.infer<typeof inventorySchema>

class LiveRefreshFailure extends Error {
  constructor(
    readonly result: PluginMutationResult,
    readonly selectionComplete: boolean
  ) {
    super('Completed live operation could not refresh its inventory.')
  }
}

async function refreshInventory(
  read: () => Promise<Inventory>,
  result: Change,
  hasHostSide: boolean,
  selectionComplete: boolean
): Promise<Inventory> {
  try {
    return await read()
  } catch (error) {
    if (result.application === 'failed' || result.application === 'cancelled') throw error
    if (error instanceof LivePluginRpcError || error instanceof ManagedPluginCommandError) {
      throw new LiveRefreshFailure(
        { hasHostSide, application: result.application },
        selectionComplete
      )
    }
    throw error
  }
}

function decode<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ManagedPluginCommandError(
      'managed-protocol',
      pluginMessage('main.plugin.live.resultUnknown')
    )
  }
  return parsed.data
}

export interface LivePluginUpdateRequest {
  lease: Extract<PluginProfileLease, { mode: 'live' }>
  /** 主进程解析并与运行态版本复核的 DSH 入口，仅用于包布局预检。 */
  entry?: string
  name: string
  version: string
  registry: PluginRegistryOption
  previous: PluginInfo | null
  enable: boolean
  incompatible: boolean
  oldRegistry: PluginRegistryOption
  hasHostSide: boolean
  validateConfirmation?(): Promise<void>
}

export type LivePluginAuxiliaryRequest = {
  lease: Extract<PluginProfileLease, { mode: 'live' }>
  entry?: string
} & (
  | {
      kind: 'source-install'
      spec: string
      registry: PluginRegistryOption
      enable?: boolean
      expected?: { name: string; version: string }
    }
  | { kind: 'remove'; name: string; hasHostSide: boolean }
)

interface LiveExecutorOptions {
  createClient?: typeof createLivePluginClient
  beginMutation?: typeof beginLivePluginMutation
  assertPnpmProfile?: (profileDir: string, entry: string) => Promise<void>
}

async function assertPackageProfile(
  options: LiveExecutorOptions,
  request: { lease: PluginProfileLease; entry?: string }
): Promise<void> {
  if (!options.assertPnpmProfile) return
  if (!request.entry)
    throw rejectPluginLease({
      reason: 'entry',
      check: 'live-entry-missing',
      evidence: { profile: request.lease.profileDir }
    })
  await assertPluginPnpmProfile(options.assertPnpmProfile, request.lease.profileDir, request.entry)
}

const isPackageMutation = (method: LivePluginMethod): boolean =>
  method === 'installBundle' || method === 'updateBundle' || method === 'removeBundle'

function rejectLiveFailure(
  mutation: ReturnType<typeof beginLivePluginMutation> | null,
  error: unknown
): never {
  const unknown =
    (error instanceof LivePluginRpcError && error.outcome === 'unknown') ||
    (error instanceof ManagedPluginCommandError && error.reason === 'managed-protocol')
  if (mutation) {
    if (unknown) {
      mutation.unknown()
      throw new ManagedPluginCommandError(
        'managed-protocol',
        pluginMessage('main.plugin.live.resultUnknown')
      )
    }
    mutation.settle()
  }
  if (error instanceof LivePluginRpcError || (!mutation && unknown)) {
    throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.live.unavailable'))
  }
  throw error
}

/** 来源安装与卸载也交给运行中 Host，不以关闭实例作为前提。 */
export function createLivePluginAuxiliaryExecutor(options: LiveExecutorOptions = {}) {
  return async (
    request: LivePluginAuxiliaryRequest,
    control: PluginOperationControl
  ): Promise<PluginMutationResult> => {
    const { lease } = request
    if (options.assertPnpmProfile) {
      await lease.assertCurrent()
      await assertPackageProfile(options, request)
    }
    const client = (options.createClient ?? createLivePluginClient)(lease, {
      assertCurrent: lease.assertCurrent,
      preparationSignal: control.signal
    })
    let mutation: ReturnType<typeof beginLivePluginMutation> | null = null
    const inventory = async () => decode(inventorySchema, await client.call('listBundles', {}))
    const invoke = async (method: LivePluginMethod, args: Record<string, unknown>) => {
      await lease.assertCurrent()
      if (isPackageMutation(method)) await assertPackageProfile(options, request)
      const result = decode(changeSchema, await client.call(method, args))
      if (result.application === 'failed' || result.application === 'cancelled') {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.live.failed', {
            reason: redactSecret(
              redactLine(result.error?.diagnostic ?? result.error?.code ?? result.application)
            ).slice(0, 2048)
          })
        )
      }
      return result
    }
    try {
      await client.connect()
      control.checkCancelled()
      const before = await inventory()
      if (
        request.kind === 'remove' &&
        !before.some((item) => item.name === request.name && item.installed)
      ) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.changedDuringPreparation')
        )
      }
      await lease.assertCurrent()
      await assertPackageProfile(options, request)
      await control.closeCancellation()
      mutation = (options.beginMutation ?? beginLivePluginMutation)(lease.profileDir)
      let result: Change
      if (request.kind === 'remove') {
        await control.setPhase('removing', pluginMessage('main.plugin.phase.removing'))
        result = await invoke('removeBundle', { name: request.name })
        if (
          (await refreshInventory(inventory, result, request.hasHostSide, true)).some(
            (item) => item.name === request.name && item.installed
          )
        ) {
          throw new ManagedPluginCommandError(
            'managed-protocol',
            pluginMessage('main.plugin.live.resultUnknown')
          )
        }
      } else {
        await control.setPhase('installing', pluginMessage('main.plugin.phase.liveInstalling'))
        result = await invoke('installBundle', {
          spec: request.spec,
          options: {
            registry: pluginRegistryUrl(request.registry),
            enabled: false,
            saveExact: true,
            requestId: randomUUID(),
            ...(request.expected ? { expected: request.expected } : {})
          }
        })
        const name = result.bundle
        const beforeEnabled = before.find((item) => item.name === name)?.enabled ?? false
        const enabled = request.enable ?? before.find((item) => item.name === name)?.enabled ?? true
        let installed = (
          await refreshInventory(inventory, result, true, enabled === beforeEnabled)
        ).find((item) => item.name === name)
        if (
          !name ||
          !installed?.installed ||
          (request.expected &&
            (name !== request.expected.name || installed.version !== request.expected.version))
        ) {
          throw new ManagedPluginCommandError(
            'managed-protocol',
            pluginMessage('main.plugin.live.resultUnknown')
          )
        }
        if (!beforeEnabled && installed.enabled !== false) {
          throw new ManagedPluginCommandError(
            'managed-protocol',
            pluginMessage('main.plugin.live.resultUnknown')
          )
        }
        if (installed.enabled !== enabled) {
          await control.setPhase('applying', pluginMessage('main.plugin.phase.liveApplying'))
          const selection = await invoke('setBundleEnabled', { name, enabled })
          if (selection.application !== 'applied')
            result = {
              ...selection,
              application:
                result.application === 'overridden' ? 'overridden' : selection.application
            }
          installed = (await refreshInventory(inventory, result, true, true)).find(
            (item) => item.name === name
          )
          if (
            !installed?.installed ||
            installed.enabled !== enabled ||
            (request.expected && installed.version !== request.expected.version)
          ) {
            throw new ManagedPluginCommandError(
              'managed-protocol',
              pluginMessage('main.plugin.live.resultUnknown')
            )
          }
        }
      }
      await lease.assertCurrent()
      const application = result.application
      if (application === 'failed' || application === 'cancelled') {
        throw new ManagedPluginCommandError(
          'managed-protocol',
          pluginMessage('main.plugin.live.resultUnknown')
        )
      }
      mutation.settle()
      mutation = null
      return { hasHostSide: request.kind === 'remove' ? request.hasHostSide : true, application }
    } catch (error) {
      if (!mutation) control.checkCancelled()
      if (error instanceof LiveRefreshFailure) {
        mutation?.settle()
        if (error.selectionComplete) {
          return {
            ...error.result,
            refreshWarning: pluginMessage('main.plugin.live.refreshFailed')
          }
        }
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.live.selectionUnconfirmed')
        )
      }
      rejectLiveFailure(mutation, error)
    } finally {
      client.close()
    }
  }
}

/** 调用真实 Host 的插件生命周期；不以文件写入推断激活，不停止整个实例。 */
export function createLivePluginExecutor(options: LiveExecutorOptions = {}) {
  return async (
    request: LivePluginUpdateRequest,
    control: PluginOperationControl
  ): Promise<PluginMutationResult> => {
    const { lease, name, version, previous } = request
    const spec = `${name}@${version}`
    if (options.assertPnpmProfile) {
      await lease.assertCurrent()
      await assertPackageProfile(options, request)
    }
    const client: LivePluginClient = (options.createClient ?? createLivePluginClient)(lease, {
      assertCurrent: lease.assertCurrent,
      preparationSignal: control.signal
    })
    let mutation: ReturnType<typeof beginLivePluginMutation> | null = null
    const invalidResponse = (): never => {
      throw new ManagedPluginCommandError(
        'managed-protocol',
        pluginMessage('main.plugin.live.resultUnknown')
      )
    }
    const inventory = async () => {
      return decode(inventorySchema, await client.call('listBundles', {}))
    }
    const invoke = async (
      method: LivePluginMethod,
      args: Record<string, unknown>
    ): Promise<Change> => {
      await lease.assertCurrent()
      if (isPackageMutation(method)) await assertPackageProfile(options, request)
      return decode(changeSchema, await client.call(method, args))
    }
    const failure = (result: Change, restore?: Change): never => {
      const detail = result.error?.diagnostic ?? result.error?.code ?? result.application
      const pending = result.pendingBuilds?.length
        ? ` ${pluginMessage('main.plugin.live.pendingBuilds', { names: result.pendingBuilds.join(', ') })}`
        : ''
      const recovery = restore
        ? pluginMessage(
            restore.application === 'failed' || restore.application === 'cancelled'
              ? 'main.plugin.live.restoreFailed'
              : 'main.plugin.live.restored'
          )
        : ''
      const message = pluginMessage('main.plugin.live.failed', {
        reason: redactSecret(redactLine(`${detail}${pending}${recovery}`)).slice(0, 2048)
      })
      if (restore && (restore.application === 'failed' || restore.application === 'cancelled'))
        throw new PluginUpdateRecoveryError(message)
      throw new InstanceStoreError('invalid-state', message)
    }
    const requireSuccess = (result: Change): Change => {
      if (result.application === 'failed' || result.application === 'cancelled') failure(result)
      return result
    }
    try {
      await client.connect()
      control.checkCancelled()
      const current = (await inventory()).find((item) => item.name === name)
      if (
        previous
          ? !current?.installed ||
            current.version !== previous.version ||
            (previous.enabled !== null && current.enabled !== previous.enabled)
          : current?.installed
      ) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.changedDuringPreparation')
        )
      }
      control.checkCancelled()
      await request.validateConfirmation?.()
      await lease.assertCurrent()
      await assertPackageProfile(options, request)
      await control.closeCancellation()
      mutation = (options.beginMutation ?? beginLivePluginMutation)(lease.profileDir)
      if (request.incompatible) {
        requireSuccess(
          await invoke('setVersionExemption', {
            packageVersion: spec,
            runtimeVersion: lease.version,
            enabled: true,
            acceptRisk: true
          })
        )
      }
      await control.setPhase(
        'installing',
        pluginMessage(
          previous ? 'main.plugin.phase.liveUpdating' : 'main.plugin.phase.liveInstalling'
        )
      )
      let result: Change
      let selectionComplete = request.enable || current?.enabled !== true
      if (previous && previous.version !== version) {
        selectionComplete = current?.enabled === request.enable
        await lease.assertCurrent()
        await assertPackageProfile(options, request)
        const update = decode(
          updateSchema,
          await client.call('updateBundle', {
            name,
            version,
            options: { registry: pluginRegistryUrl(request.registry), requestId: randomUUID() }
          })
        )
        // dsh 在进入更新前拒绝时 step=check 且 from=''；它仍是官方失败回执，不是未知结果。
        const refusedBeforeUpdate =
          update.step === 'check' &&
          update.from === '' &&
          update.result.changed === false &&
          update.result.application === 'failed' &&
          update.restore === undefined
        if (update.to !== version || (update.from !== previous.version && !refusedBeforeUpdate))
          invalidResponse()
        if (update.result.application === 'failed' || update.result.application === 'cancelled') {
          failure(update.result, update.restore)
        }
        result = update.result
      } else {
        const install = (enabled: boolean, target = version, registry = request.registry) =>
          invoke('installBundle', {
            spec: `${name}@${target}`,
            options: {
              registry: pluginRegistryUrl(registry),
              enabled,
              saveExact: true,
              requestId: randomUUID(),
              expected: { name, version: target }
            }
          })
        result = await install(request.enable)
        // HMR 拒绝直接覆盖同名依赖；明确拒绝后才走官方移除与重装，不重发未知请求。
        if (
          previous &&
          result.application === 'failed' &&
          result.error?.code === 'already-installed'
        ) {
          requireSuccess(await invoke('removeBundle', { name }))
          result = await install(request.enable)
          if (result.application === 'failed' || result.application === 'cancelled') {
            if (result.stage === 'enable') {
              const removal = await invoke('removeBundle', { name })
              if (removal.application === 'failed' || removal.application === 'cancelled')
                failure(result, removal)
            }
            const restored = await install(
              previous.enabled !== false,
              previous.version,
              request.oldRegistry
            )
            failure(result, restored)
          }
          selectionComplete = true
        }
        requireSuccess(result)
      }
      if (
        (result.version !== undefined && result.version !== version) ||
        (result.bundle !== undefined && result.bundle !== name)
      )
        return invalidResponse()
      await control.setPhase('validating', pluginMessage('main.plugin.phase.validating'))
      await lease.assertCurrent()
      let installed = (
        await refreshInventory(inventory, result, request.hasHostSide, selectionComplete)
      ).find((item) => item.name === name)
      if (!installed?.installed || installed.version !== version) return invalidResponse()
      if (installed.enabled !== request.enable) {
        await control.setPhase('applying', pluginMessage('main.plugin.phase.liveApplying'))
        const selection = requireSuccess(
          await invoke('setBundleEnabled', { name, enabled: request.enable })
        )
        if (selection.application !== 'applied') {
          result = {
            ...selection,
            application: result.application === 'overridden' ? 'overridden' : selection.application
          }
        }
        installed = (await refreshInventory(inventory, result, request.hasHostSide, true)).find(
          (item) => item.name === name
        )
        if (
          !installed?.installed ||
          installed.version !== version ||
          installed.enabled !== request.enable
        )
          return invalidResponse()
      }
      await lease.assertCurrent()
      mutation.settle()
      mutation = null
      const application = result.application
      if (application === 'failed' || application === 'cancelled') return invalidResponse()
      return {
        hasHostSide: request.hasHostSide,
        application
      }
    } catch (error) {
      if (!mutation) control.checkCancelled()
      if (error instanceof LiveRefreshFailure) {
        mutation?.settle()
        if (error.selectionComplete) {
          return {
            ...error.result,
            refreshWarning: pluginMessage('main.plugin.live.refreshFailed')
          }
        }
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.live.selectionUnconfirmed')
        )
      }
      rejectLiveFailure(mutation, error)
    } finally {
      client.close()
    }
  }
}
