import { createHash, randomUUID } from 'node:crypto'
import type {
  LocalInstance,
  PluginEnqueueUpgradeInput,
  PluginInfo,
  PluginInstallPlan,
  PluginQueuePreviewOptions,
  PluginRegistryOption,
  PluginSecurityReport,
  PluginUpgradeQueueApproval,
  PluginVersionCatalog
} from '@shared/contracts'
import { securityHardBlocked, securityNeedsAcknowledgement } from '@shared/plugin-security'
import { InstanceStoreError } from '../registry/instance-store'
import type { DshCommandEntry } from './plugin-dsh-entry'
import type { PluginOperationControl, createPluginOperations } from './plugin-operations'
import {
  createPluginUpgradeQueue,
  PluginQueueConfirmationChangedError
} from './plugin-upgrade-queue'
import { pluginMessage } from './plugin-messages'
import { comparePluginVersions, pluginSemver } from './plugin-version-compatibility'
import type { createPluginUpdateExecutor } from './plugin-update-executor'
import { isManagedProfileQuarantined } from './plugin-managed-command'
import { profileWriteBusy, waitForPluginProfileIdle } from './plugin-profile-window'
import type { InstallPlanOptions } from './plugin-install-plan'

const TTL_MS = 10 * 60_000
const CAP = 100
interface Baseline {
  instance: LocalInstance
  entry: DshCommandEntry
  inventory: PluginInfo[]
  catalog: PluginVersionCatalog
  at: number
}
interface InventorySnapshot {
  entry: DshCommandEntry
  inventory: PluginInfo[]
}
interface Confirmation {
  instance: LocalInstance
  profile: string
  registry: PluginRegistryOption
  context: string
  entry: DshCommandEntry
  previous: PluginInfo
  plan: PluginInstallPlan
  report: PluginSecurityReport
  integrity: string
  expiresAt: number
  binding?: string
  /** 已入队：用户对该项的授权在队列内持续有效，执行前由摘要复核保证条件未变。 */
  queued?: boolean
}
interface Dependencies {
  operations: ReturnType<typeof createPluginOperations>
  profile(instance: LocalInstance): string
  context(instance: LocalInstance): string
  resolveEntry(instance: LocalInstance): Promise<DshCommandEntry>
  list(instance: LocalInstance, entry: DshCommandEntry, locale?: 'zh' | 'en'): Promise<PluginInfo[]>
  plan(
    instance: LocalInstance,
    spec: string,
    registry: PluginRegistryOption,
    options?: InstallPlanOptions
  ): Promise<PluginInstallPlan>
  security(
    instance: LocalInstance,
    spec: string,
    registry: PluginRegistryOption
  ): Promise<PluginSecurityReport>
  cachedSecurity(
    spec: string,
    registry: PluginRegistryOption,
    inventory: PluginInfo[]
  ): Promise<PluginSecurityReport>
  artifact(
    name: string,
    version: string,
    registry: PluginRegistryOption,
    signal: AbortSignal
  ): Promise<{ integrity: string; dispose(): Promise<void> }>
  assertContext(instance: LocalInstance, entry: DshCommandEntry): Promise<void>
  assertUnlocked(instance: LocalInstance, name: string): Promise<void>
  /** 只读快照不需要拒绝正在收尾的写入；执行路径仍用完整闸门。 */
  assertVersionUnlocked(instance: LocalInstance, name: string): Promise<void>
  execute: ReturnType<typeof createPluginUpdateExecutor>
  /** 解析预检；队列每轮只对第一个执行项调用，失败不修改 profile。 */
  preflight?(
    instance: LocalInstance,
    spec: string,
    registry: PluginRegistryOption,
    signal: AbortSignal
  ): Promise<void>
  now?: () => number
}

/**
 * 不把报告日期、取数耗时或扫描覆盖范围当作授权变化；包体与决策相关风险必须完全一致。
 * `partial` 只说明可选检查是否全部完成，info 级 finding 只作提示，都不参与风险判定。
 * 检查项保留 `skip` 原值：它表示这一次没有取到结论，是否构成变化由
 * `upgradeConfirmationChanges` 判断。
 */
function confirmationSummary(value: Confirmation) {
  const { previous, plan, report } = value
  return {
    profile: value.profile,
    context: value.context,
    entry: value.entry,
    from: previous.version,
    source: previous.installSource,
    enabled: previous.enabled,
    target: plan.installSpec,
    registry: value.registry,
    compatible: plan.compatible,
    dshPeer: plan.dshPeer,
    dshVersion: plan.dshVersion,
    integrity: value.integrity,
    fingerprint: report.fingerprint,
    verdict: report.verdict,
    essentialComplete: report.essentialComplete,
    checks: report.checks.map(({ id, code, level, params }) => ({
      id,
      code,
      level,
      params: id === 'reputation' ? undefined : params
    })),
    findings: report.findings
      .filter((finding) => finding.level !== 'info')
      .map(({ code, level, refs }) => ({ code, level, refs: [...refs].sort() }))
      .sort((a, b) => a.code.localeCompare(b.code)),
    publisher: report.facts.publisher,
    maintainers: [...report.facts.maintainers].sort(),
    scripts: report.facts.installScripts,
    nativeModules: report.facts.nativeModules,
    sources: report.facts.nonRegistryDependencies
  }
}

export function upgradeConfirmationDigest(value: Confirmation): string {
  return createHash('sha256')
    .update(JSON.stringify(confirmationSummary(value)))
    .digest('hex')
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectChangedPaths(
  before: unknown,
  after: unknown,
  path: string,
  changed: string[]
): void {
  if (Object.is(before, after)) return
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length)
    for (let index = 0; index < length; index += 1)
      collectChangedPaths(before[index], after[index], `${path}[${index}]`, changed)
    return
  }
  if (plainObject(before) && plainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    for (const key of keys)
      collectChangedPaths(before[key], after[key], path === '' ? key : `${path}.${key}`, changed)
    return
  }
  changed.push(path)
}

const RISK_LEVELS: ReadonlySet<string> = new Set(['warn', 'danger', 'blocked'])

/** 检查项的 `skip` 表示这次没取到结论；只有两侧都有结论，或当前侧出现风险结论时才算变化。 */
function checkChanges(
  approved: ReturnType<typeof confirmationSummary>['checks'],
  current: ReturnType<typeof confirmationSummary>['checks']
): string[] {
  const before = new Map(approved.map((check) => [check.id, check]))
  const changed: string[] = []
  for (const check of current) {
    const previous = before.get(check.id)
    const bothEvaluated =
      previous !== undefined && previous.level !== 'skip' && check.level !== 'skip'
    if (!bothEvaluated && !RISK_LEVELS.has(check.level)) continue
    if (previous === undefined) changed.push(`checks.${check.id}`)
    else collectChangedPaths(previous, check, `checks.${check.id}`, changed)
  }
  return changed
}

/** 只返回变化的摘要字段路径，不返回字段值；check 按 id 标识，便于定位安全检查差异。 */
function upgradeConfirmationChanges(before: Confirmation, after: Confirmation): string[] {
  const approved = confirmationSummary(before)
  const current = confirmationSummary(after)
  const changed: string[] = []
  const { checks: approvedChecks, ...approvedRest } = approved
  const { checks: currentChecks, ...currentRest } = current
  collectChangedPaths(approvedRest, currentRest, '', changed)
  changed.push(...checkChanges(approvedChecks, currentChecks))
  return changed
}

/** 主进程拥有的单项授权、稳定目录缓存和执行前复核；没有跨重启恢复路径。 */
export function createPluginUpgradeConfirmations(deps: Dependencies) {
  const queue = createPluginUpgradeQueue(deps.operations)
  const now = deps.now ?? Date.now
  const approvals = new Map<string, Confirmation>()
  const baselines = new Map<string, Baseline>()
  const inventories = new Map<
    string,
    { entry: DshCommandEntry; inventory: PluginInfo[]; at: number }
  >()
  const previews = new Map<
    string,
    { instanceId: string; controller: AbortController; settled: Promise<void> }
  >()
  const cacheKey = (instance: LocalInstance, name: string, registry: PluginRegistryOption) =>
    `${instance.id}\0${deps.profile(instance)}\0${name}\0${registry}`
  const inventoryKey = (instance: LocalInstance, locale: 'zh' | 'en' = 'zh') =>
    `${instance.id}\0${deps.context(instance)}\0${locale}`
  function rememberInventory(
    instance: LocalInstance,
    entry: DshCommandEntry,
    inventory: PluginInfo[],
    locale: 'zh' | 'en' = 'zh'
  ): void {
    prune(inventories)
    inventories.set(
      inventoryKey(instance, locale),
      structuredClone({ entry, inventory, at: now() })
    )
  }
  /** 最近一次稳定清单：profile 正在写入时预览用它，不再重新读盘。 */
  function latestInventory(instance: LocalInstance): InventorySnapshot | null {
    prune(inventories)
    for (const locale of ['zh', 'en'] as const) {
      const cached = inventories.get(inventoryKey(instance, locale))
      if (cached)
        return {
          entry: structuredClone(cached.entry),
          inventory: structuredClone(cached.inventory)
        }
    }
    return null
  }
  /** 快照必须与当前 dsh 入口一致，否则按不可用处理，不能拿旧入口的清单顶替。 */
  async function stableInventory(instance: LocalInstance): Promise<InventorySnapshot | null> {
    const snapshot = latestInventory(instance)
    if (!snapshot) return null
    const entry = await deps.resolveEntry(instance).catch(() => null)
    if (!entry || entry.entry !== snapshot.entry.entry || entry.version !== snapshot.entry.version)
      return null
    return { entry, inventory: snapshot.inventory }
  }
  function prune<T extends { at?: number; expiresAt?: number }>(values: Map<string, T>): void {
    for (const [key, value] of values)
      if ((value.expiresAt ?? (value.at ?? 0) + TTL_MS) <= now()) values.delete(key)
    while (values.size >= CAP) values.delete(values.keys().next().value!)
  }
  function checkPrevious(
    previous: PluginInfo | undefined,
    version: string
  ): asserts previous is PluginInfo {
    if (
      !previous ||
      !previous.updateCheckable ||
      !pluginSemver(previous.version) ||
      !pluginSemver(version) ||
      comparePluginVersions(version, previous.version) <= 0
    )
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.newerRequired')
      )
  }
  async function read(
    instance: LocalInstance,
    name: string,
    version: string,
    registry: PluginRegistryOption,
    signal: AbortSignal,
    cached?: Baseline,
    preparedIntegrity?: string,
    snapshot?: InventorySnapshot
  ): Promise<Confirmation> {
    signal.throwIfAborted()
    const entry = cached?.entry ?? snapshot?.entry ?? (await deps.resolveEntry(instance))
    await deps.assertContext(instance, entry)
    await deps.assertVersionUnlocked(instance, name)
    const inventory = cached?.inventory ?? snapshot?.inventory ?? (await deps.list(instance, entry))
    const previous = inventory.find((plugin) => plugin.name === name)
    checkPrevious(previous, version)
    const candidate = cached?.catalog.versions.find((item) => item.version === version)
    const plan: PluginInstallPlan = candidate
      ? {
          installSpec: `${name}@${version}`,
          input: `${name}@${version}`,
          kind: 'npm',
          packageName: name,
          targetVersion: version,
          latestVersion: null,
          versionSource: 'requested',
          publishedAt: candidate.publishedAt,
          dshPeer: candidate.dshPeer,
          dshVersion: entry.version,
          compatible: candidate.compatible,
          installedVersion: previous.version
        }
      : await deps.plan(instance, `${name}@${version}`, registry, {
          installedVersion: previous.version
        })
    const report =
      cached || snapshot
        ? await deps.cachedSecurity(plan.installSpec, registry, inventory)
        : await deps.security(instance, plan.installSpec, registry)
    signal.throwIfAborted()
    const artifact = await deps.artifact(name, version, registry, signal)
    let integrity: string
    try {
      integrity = artifact.integrity
      if (preparedIntegrity !== undefined && integrity !== preparedIntegrity)
        throw new PluginQueueConfirmationChangedError()
    } finally {
      await artifact
        .dispose()
        .catch((error) => console.warn('[plugin] Could not dispose prepared artifact', error))
    }
    signal.throwIfAborted()
    await deps.assertContext(instance, entry)
    if (!cached && !snapshot) {
      const final = (await deps.list(instance, entry)).find((plugin) => plugin.name === name)
      if (
        !final ||
        final.version !== previous.version ||
        final.installSource !== previous.installSource ||
        final.enabled !== previous.enabled
      )
        throw new PluginQueueConfirmationChangedError()
    }
    return {
      instance: structuredClone(instance),
      profile: deps.profile(instance),
      registry,
      context: deps.context(instance),
      entry: structuredClone(entry),
      previous: structuredClone(previous),
      plan,
      report,
      integrity,
      expiresAt: now() + TTL_MS
    }
  }
  async function verify(
    approval: Confirmation,
    registry: PluginRegistryOption,
    control: PluginOperationControl,
    preparedIntegrity?: string
  ): Promise<void> {
    // 入队后不再按预览 TTL 失效：授权属于队列项，安全结论仍由摘要逐次复核。
    if (!approval.queued && approval.expiresAt <= now())
      throw new PluginQueueConfirmationChangedError()
    let current: Confirmation
    try {
      current = await read(
        approval.instance,
        approval.previous.name,
        approval.plan.targetVersion!,
        registry,
        control.signal,
        undefined,
        preparedIntegrity
      )
    } catch (error) {
      if (
        !control.signal.aborted &&
        !isManagedProfileQuarantined(approval.profile) &&
        error instanceof InstanceStoreError &&
        ['invalid-state', 'not-found'].includes(error.code)
      ) {
        baselines.delete(cacheKey(approval.instance, approval.previous.name, registry))
        throw new PluginQueueConfirmationChangedError()
      }
      throw error
    }
    if (upgradeConfirmationDigest(current) !== upgradeConfirmationDigest(approval)) {
      // 摘要不同只说明有字段变化；覆盖性差异（这次没取到结论的检查）不影响授权含义。
      const changed = upgradeConfirmationChanges(approval, current)
      if (changed.length > 0) {
        const shown = changed.slice(0, 20)
        console.warn(
          `[plugin] 升级确认条件变化 ${approval.plan.installSpec}：` +
            `${shown.length > 0 ? shown.join(', ') : '摘要不一致'}` +
            (changed.length > shown.length ? ` 等 ${changed.length} 项` : '')
        )
        baselines.delete(cacheKey(approval.instance, approval.previous.name, registry))
        throw new PluginQueueConfirmationChangedError()
      }
    }
  }
  return {
    rememberCatalog(
      instance: LocalInstance,
      entry: DshCommandEntry,
      inventory: PluginInfo[],
      catalog: PluginVersionCatalog
    ): void {
      prune(baselines)
      baselines.set(
        cacheKey(instance, catalog.name, catalog.registry),
        structuredClone({ instance, entry, inventory, catalog, at: now() })
      )
      rememberInventory(instance, entry, inventory)
    },
    async rememberInventory(instance: LocalInstance, entry: DshCommandEntry): Promise<void> {
      await deps.assertContext(instance, entry)
      const [zh, en] = await Promise.all([
        deps.list(instance, entry, 'zh'),
        deps.list(instance, entry, 'en')
      ])
      rememberInventory(instance, entry, zh, 'zh')
      rememberInventory(instance, entry, en, 'en')
    },
    async inventory(
      instance: LocalInstance,
      entry: DshCommandEntry,
      locale: 'zh' | 'en' = 'zh'
    ): Promise<PluginInfo[]> {
      prune(inventories)
      const cached = inventories.get(inventoryKey(instance, locale))
      if (
        deps.operations.busy(deps.profile(instance)) &&
        cached &&
        cached.entry.entry === entry.entry &&
        cached.entry.version === entry.version
      )
        return structuredClone(
          cached.inventory.map((item) => ({
            ...item,
            inventorySnapshotAt: new Date(cached.at).toISOString()
          }))
        )
      // 清单是展示与检查输入，不能长期占住写窗口；仅在写进行中且无稳定快照时短暂等待。
      if (deps.operations.busy(deps.profile(instance)))
        await waitForPluginProfileIdle(deps.profile(instance), 2_000)
      await deps.assertContext(instance, entry)
      const inventory = await deps.list(instance, entry, locale)
      // 写操作进行中读到的清单可能跨在一次切换中间，不能当作稳定快照缓存。
      if (!deps.operations.busy(deps.profile(instance)))
        rememberInventory(instance, entry, inventory, locale)
      return inventory
    },
    repository(instance: LocalInstance, name: string, version: string): string | null {
      for (const approval of approvals.values()) {
        if (
          approval.expiresAt > now() &&
          approval.instance.id === instance.id &&
          approval.profile === deps.profile(instance) &&
          approval.previous.name === name &&
          approval.plan.targetVersion === version
        )
          return approval.report.facts.repositoryUrl
      }
      return null
    },
    withMetadataWindow<T>(instance: LocalInstance, work: () => Promise<T>): Promise<T> {
      return queue.withPreview(deps.profile(instance), new AbortController().signal, work)
    },
    async preview(
      instance: LocalInstance,
      name: string,
      version: string,
      registry: PluginRegistryOption,
      options: PluginQueuePreviewOptions
    ): Promise<PluginUpgradeQueueApproval> {
      queue.assertOpen()
      if (previews.size >= 20)
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.full'))
      const requestId = options.requestId ?? randomUUID()
      if (previews.has(requestId))
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.alreadySubmitted')
        )
      const controller = new AbortController()
      let finish!: () => void
      const settled = new Promise<void>((resolve) => {
        finish = resolve
      })
      previews.set(requestId, { instanceId: instance.id, controller, settled })
      try {
        prune(baselines)
        let cached = baselines.get(cacheKey(instance, name, registry))
        if (
          cached &&
          (deps.context(instance) !== deps.context(cached.instance) ||
            !cached.catalog.versions.some(
              (item) => item.version === version && item.bundle && item.compatible !== null
            ))
        )
          cached = undefined
        if (cached) {
          // dsh 入口或版本变化后，旧基线里的清单与兼容判断都不再适用。
          const current = await deps.resolveEntry(instance).catch(() => null)
          if (
            !current ||
            current.entry !== cached.entry.entry ||
            current.version !== cached.entry.version
          )
            cached = undefined
        }
        // profile 正在写入时读不到稳定清单：改用最近一次稳定快照，网络取数与安全扫描不再占住写窗口。
        // 执行前 verify 仍会重读并比对摘要，快照过期只会让该项暂停为「确认变化」。
        const snapshot =
          cached === undefined && profileWriteBusy(deps.profile(instance))
            ? await stableInventory(instance)
            : null
        const confirmation = cached
          ? await read(instance, name, version, registry, controller.signal, cached)
          : snapshot
            ? await read(
                instance,
                name,
                version,
                registry,
                controller.signal,
                undefined,
                undefined,
                snapshot
              )
            : await queue.withPreview(deps.profile(instance), controller.signal, () =>
                read(instance, name, version, registry, controller.signal)
              )
        queue.assertOpen()
        controller.signal.throwIfAborted()
        prune(approvals)
        const approvalId = randomUUID()
        approvals.set(approvalId, structuredClone(confirmation))
        return structuredClone({
          approvalId,
          expiresAt: new Date(confirmation.expiresAt).toISOString(),
          previewSource: cached ? ('cached' as const) : ('fresh' as const),
          baselineAt: new Date(cached?.at ?? now()).toISOString(),
          plan: confirmation.plan,
          report: confirmation.report
        })
      } finally {
        previews.delete(requestId)
        finish()
      }
    },
    async enqueue(instance: LocalInstance, input: PluginEnqueueUpgradeInput) {
      queue.assertOpen()
      const intent = JSON.stringify({
        approvalId: input.approvalId,
        securityAcknowledged: input.securityAcknowledged,
        compatibilityAcknowledged: input.compatibilityAcknowledged
      })
      const approval = approvals.get(input.approvalId)
      if (
        !approval ||
        approval.instance.id !== instance.id ||
        approval.profile !== deps.profile(instance) ||
        approval.context !== deps.context(instance)
      )
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.expired'))
      const operationInput = {
        name: approval.previous.name,
        kind: 'upgrade' as const,
        targetVersion: approval.plan.targetVersion,
        operationId: input.operationId,
        intent
      }
      const replay = await deps.operations.replayQueued(
        instance.id,
        deps.profile(instance),
        operationInput
      )
      if (replay) return replay
      if (approval.expiresAt <= now())
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.expired'))
      const binding = `${input.operationId}\0${intent}`
      if (approval.binding && approval.binding !== binding)
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.operation.targetConflict')
        )
      if (
        securityHardBlocked(approval.report) ||
        approval.plan.compatible === null ||
        (securityNeedsAcknowledgement(approval.report) && !input.securityAcknowledged) ||
        (approval.plan.compatible === false && !input.compatibilityAcknowledged)
      )
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.queue.acknowledge')
        )
      approval.binding = binding
      approval.queued = true
      const registry = approval.registry
      try {
        return await queue.enqueue(
          instance.id,
          approval.profile,
          operationInput,
          async (control) => {
            await verify(approval, registry, control)
            return deps.execute(
              {
                instance: approval.instance,
                entry: approval.entry,
                name: approval.previous.name,
                version: approval.plan.targetVersion!,
                registry,
                previous: approval.previous,
                enable: approval.previous.enabled !== false,
                securityAcknowledged: input.securityAcknowledged,
                compatibilityAcknowledged: input.compatibilityAcknowledged,
                validateConfirmation: (integrity) => verify(approval, registry, control, integrity)
              },
              control
            )
          },
          async (control) => {
            if (!deps.preflight) return
            await control.setPhase('preparing', pluginMessage('main.plugin.preflight.running'))
            await deps.preflight(
              approval.instance,
              `${approval.previous.name}@${approval.plan.targetVersion!}`,
              registry,
              control.signal
            )
          }
        )
      } catch (error) {
        // 未被接受时不占用授权绑定，用户修正原因后可用新标识重试。
        if (approval.binding === binding) approval.binding = undefined
        approval.queued = false
        throw error
      }
    },
    async cancel(instanceId: string, operationId: string): Promise<{ cancelled: boolean }> {
      const preview = previews.get(operationId)
      if (preview?.instanceId === instanceId) {
        preview.controller.abort()
        await preview.settled
        return { cancelled: true }
      }
      return queue.cancel(instanceId, operationId)
    },
    resume: queue.resume,
    async stop(): Promise<void> {
      for (const preview of previews.values()) preview.controller.abort()
      approvals.clear()
      baselines.clear()
      inventories.clear()
      await Promise.all([
        queue.stop(),
        deps.operations.stopAdmission(),
        ...[...previews.values()].map((preview) => preview.settled)
      ])
    },
    drain: queue.drain
  }
}
