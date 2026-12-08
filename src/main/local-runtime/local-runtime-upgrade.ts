/**
 * 本机实例的 dsh 版本升级编排。
 *
 * 升级对象经 dsh-source-policy 判定，与版本检查、启动路径共用同一判据：
 * 系统 dsh 先探测安装方式：npm 全局安装用系统 npm 原位升级（二次确认后），
 * 其余布局仍拒绝，提示使用原安装器手动升级。
 * 其余情况（隔离空间，或公共空间实际跑 hub 副本）都升级 hub 自己的运行时。
 */
import type { DshVersionProgressEvent, LocalInstance } from '@shared/contracts'
import {
  listInstalledVersions,
  type InstallProgress,
  type RuntimeInstaller
} from './runtime-installer'
import { isExternalRuntime, resolveSystemDshUsage } from './dsh-source-policy'
import { InstanceStoreError, type InstanceStore } from '../registry/instance-store'
import type { PathProbe } from './runtime-source'
import type { LocalRuntimeManager } from './local-runtime'
import { pluginMessage } from './plugin-messages'
import { systemDshReasonKey, type SystemDshInstaller } from './system-dsh-install'

export interface UpgradeOrchestratorDeps {
  installer: RuntimeInstaller
  pathProbe?: PathProbe
  /** 升级编排完成后回写 dshVersion。 */
  store: Pick<InstanceStore, 'update'>
  /** 系统 dsh 的安装方式探测与原位 npm 升级；缺省时系统升级仍拒绝。 */
  systemDsh?: SystemDshInstaller
  /** 系统 dsh 原位升级的二次确认；缺省视为拒绝。 */
  confirmSystemUpgrade?: (request: {
    latest: string
    current: string
    prefix: string
  }) => Promise<boolean>
  /** 升级进度发布。 */
  emitUpgrade(event: DshVersionProgressEvent): void
  /** 单飞守卫：同一实例的升级进行中重复触发直接忽略。 */
  upgradingIds: Set<string>
  now: () => number
  /**
   * 生命周期访问：升级过程中要停旧进程、装完原样重启、查当前状态。
   * 由管理器构造完成后注入（升级只在被调用时才用到），避免与工厂自引用。
   */
  lifecycle: () => Pick<LocalRuntimeManager, 'statusOf' | 'stop' | 'start'>
}

export function createUpgradeOrchestrator(deps: UpgradeOrchestratorDeps) {
  const { installer, pathProbe, store, emitUpgrade, upgradingIds, now } = deps

  return async function upgradeInstance(instance: LocalInstance): Promise<void> {
    const id = instance.id
    // 单飞守卫：同一实例的升级进行中重复触发直接忽略，避免并发写同一隔离目录。
    if (upgradingIds.has(id)) return
    upgradingIds.add(id)
    const at = (): string => new Date(now()).toISOString()
    /**
     * 升级主序列：运行中先停 → 下载安装 → 回写版本 → 原样重启，末尾 done=100。
     * 仅升级 Hub 自有运行时；系统 dsh 在进入此序列前拒绝。
     */
    const runUpgrade = async (
      version: string,
      install: (onProgress: (progress: InstallProgress) => void) => Promise<unknown>
    ): Promise<void> => {
      const lifecycle = deps.lifecycle()
      const wasRunning = lifecycle.statusOf(id)?.status === 'running'
      if (wasRunning) await lifecycle.stop(id)
      emitUpgrade({ instanceId: id, phase: 'downloading', version, at: at() })
      await install((progress) => {
        emitUpgrade({
          instanceId: id,
          phase: 'installing',
          version,
          detail: progress.detail,
          at: at()
        })
      })
      await store.update(id, { dshVersion: version })
      if (wasRunning) await lifecycle.start({ ...instance, dshVersion: version })
      emitUpgrade({ instanceId: id, phase: 'done', version, at: at() })
    }
    try {
      const runtimeSource = deps.lifecycle().statusOf(id)?.runtimeSource
      if (isExternalRuntime(runtimeSource)) {
        throw new InstanceStoreError(
          'invalid-state',
          '外部接管的 dsh 进程归用户所有，hub 不能代管升级'
        )
      }
      const decision = await resolveSystemDshUsage({
        transport: instance.transport,
        useDefaultSpace: instance.useDefaultSpace,
        launcher: instance.launcher,
        runtimeSource,
        desiredVersion: instance.dshVersion,
        listInstalledVersions: () => listInstalledVersions(installer),
        probePath: async () => (await pathProbe?.probe().catch(() => null)) ?? null
      })
      if (decision.usesSystemDsh) {
        const system = decision.pathRuntime
        if (system === null) {
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('detail.version.reason.globalUnmanaged')
          )
        }
        const install = deps.systemDsh ? await deps.systemDsh.detect(system.command) : null
        if (install?.mode !== 'npm-global') {
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage(systemDshReasonKey(install?.mode))
          )
        }
        const newest = await installer.resolveLatestVersion()
        // 确认在停实例之前：拒绝时不产生任何进度事件、不改任何状态。
        const confirmed = await deps.confirmSystemUpgrade?.({
          latest: newest,
          current: system.version,
          prefix: install.prefix
        })
        if (confirmed !== true) return
        emitUpgrade({ instanceId: id, phase: 'checking', at: at() })
        await runUpgrade(newest, (onProgress) =>
          deps.systemDsh!.install({
            install,
            version: newest,
            onProgress: (detail) => onProgress({ phase: 'installing', version: newest, detail })
          })
        )
        return
      }
      emitUpgrade({ instanceId: id, phase: 'checking', at: at() })
      const latest = await installer.resolveLatestVersion()
      await runUpgrade(latest, (onProgress) => installer.ensureInstalled(latest, onProgress))
    } catch (error) {
      emitUpgrade({
        instanceId: id,
        phase: 'error',
        error: error instanceof Error ? error.message : String(error),
        at: at()
      })
    } finally {
      upgradingIds.delete(id)
    }
  }
}
