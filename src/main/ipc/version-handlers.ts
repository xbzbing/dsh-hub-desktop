/**
 * dsh 版本通道：升级资格与更新检查、可用版本目录、触发升级与运行时确认应答。
 * 运行时来源判定经 dsh-source-policy（与启动/升级编排同一判据）；资格装配在 ipc-utils。
 */
import { ipcMain } from 'electron'
import { z } from 'zod'
import { redactLine } from '@shared/redact'
import {
  DSH_VERSION_IPC,
  type DshVersionCatalog,
  type DshVersionCheck,
  type IpcResult,
  type LocalInstance,
  type RuntimeConfirmPromptPayload
} from '@shared/contracts'
import { InstanceStoreError, requireInstance, type InstanceStore } from '../registry/instance-store'
import { compareDshVersions } from '../local-runtime/runtime-source'
import { resolveSystemDshUsage, type DshRuntimeSource } from '../local-runtime/dsh-source-policy'
import type { LocalRuntimeManager } from '../local-runtime/local-runtime'
import type { PathProbe } from '../local-runtime/runtime-source'
import { listInstalledVersions, type RuntimeInstaller } from '../local-runtime/runtime-installer'
import { systemDshReasonKey, type SystemDshInstaller } from '../local-runtime/system-dsh-install'
import type { PromptBroker } from '../ssh/prompt-broker'
import { parseId, upgradeEligibility, type IpcWrap } from './ipc-utils'
import { pluginMessage } from '../local-runtime/plugin-messages'

export interface VersionHandlerDeps {
  runtime: LocalRuntimeManager
  pathProbe?: PathProbe
  installer?: RuntimeInstaller
  /** 系统 dsh 安装方式探测；缺省按「不可代管」处理。 */
  systemDsh?: Pick<SystemDshInstaller, 'detect'>
  promptBroker: PromptBroker
}

export function registerVersionHandlers(
  store: InstanceStore,
  deps: VersionHandlerDeps,
  wrap: IpcWrap
): void {
  const resolveUsage = (record: LocalInstance, runtimeSource: DshRuntimeSource) =>
    resolveSystemDshUsage({
      transport: record.transport,
      useDefaultSpace: record.useDefaultSpace,
      launcher: record.launcher,
      runtimeSource,
      desiredVersion: record.dshVersion,
      listInstalledVersions: async () =>
        deps.installer ? listInstalledVersions(deps.installer) : [],
      probePath: async () => (await deps.pathProbe?.probe().catch(() => null)) ?? null
    })

  ipcMain.handle(
    DSH_VERSION_IPC.check,
    (_event, id: unknown): Promise<IpcResult<DshVersionCheck>> =>
      wrap(async () => {
        const instanceId = parseId(id)
        const record = await requireInstance(store, instanceId)
        if (!deps.installer) throw new InstanceStoreError('internal', 'dsh 版本管理能力不可用')
        const status = deps.runtime.statusOf(instanceId)
        let current = status?.version ?? (record.transport === 'local' ? record.dshVersion : null)
        // 'custom' 是未固定版本的占位符，不是版本号。
        if (current === 'custom') current = null
        const eligibility = upgradeEligibility(record, status?.runtimeSource)
        let reason = eligibility.reason
        let systemInstall: DshVersionCheck['systemInstall']
        let systemPrefix: string | undefined
        // 公共空间可能跑系统 dsh：current 以 PATH 实测为准（注册表里的值不权威），
        // 先探测安装方式：npm 全局可用系统 npm 原位升级，其余仍只提示手动升级。
        // 来源未知时经 dsh-source-policy 按启动路径同款计划推导，避免把将要运行的 hub 副本误当系统 dsh。
        if (eligibility.canUpgrade && record.transport === 'local') {
          const decision = await resolveUsage(record, status?.runtimeSource)
          if (decision.usesSystemDsh) {
            const system = decision.pathRuntime
            current = system?.version ?? null
            const install =
              system && deps.systemDsh ? await deps.systemDsh.detect(system.command) : null
            if (install?.mode === 'npm-global') {
              systemInstall = 'npm-global'
              systemPrefix = install.prefix
            } else if (install?.mode === 'npm-global-no-npm') {
              // 布局命中但缺 npm：不可代管，但安装方式仍是 npm 全局，原因单独说明。
              systemInstall = 'npm-global-no-npm'
              reason = 'global-npm-missing'
            } else {
              systemInstall = 'unmanaged'
              reason = 'global-unmanaged'
            }
          }
        }
        const canUpgrade = reason === undefined
        const latest = await deps.installer.resolveLatestVersion()
        // 当前版本未知时：可升级的实例按「装上即最新」算有更新；来源不可知的实例不妄报。
        const hasUpdate = current !== null ? compareDshVersions(current, latest) < 0 : canUpgrade
        return {
          current,
          latest,
          hasUpdate,
          canUpgrade,
          ...(systemInstall === undefined ? {} : { systemInstall }),
          ...(systemPrefix === undefined ? {} : { systemPrefix }),
          ...(reason === undefined ? {} : { reason })
        }
      })
  )

  ipcMain.handle(DSH_VERSION_IPC.list, (): Promise<IpcResult<DshVersionCatalog>> =>
    wrap(async () => {
      if (!deps.installer) throw new InstanceStoreError('internal', 'dsh 版本管理能力不可用')
      try {
        const [versions, installed] = await Promise.all([
          deps.installer.listAvailableVersions(),
          deps.installer.listInstalled()
        ])
        const newestFirst = (left: string, right: string): number => compareDshVersions(right, left)
        return {
          versions: [...versions].sort(newestFirst),
          installed: installed.map((item) => item.version).sort(newestFirst)
        }
      } catch (error) {
        // registry 不可达等原因：透传失败原因供向导展示，但先脱敏（剥掉 URL 查询串）
        // 并封顶长度，避免大段 stderr 灌进渲染层。
        const raw = error instanceof Error ? error.message : String(error)
        throw new InstanceStoreError('internal', redactLine(raw).slice(0, 300))
      }
    })
  )

  ipcMain.handle(DSH_VERSION_IPC.upgrade, (_event, id: unknown): Promise<IpcResult<null>> =>
    wrap(async () => {
      const instanceId = parseId(id)
      const record = await requireInstance(store, instanceId)
      const runtimeSource = deps.runtime.statusOf(instanceId)?.runtimeSource
      const eligibility = upgradeEligibility(record, runtimeSource)
      if (record.transport !== 'local' || !eligibility.canUpgrade) {
        throw new InstanceStoreError('invalid-input', '该实例不支持升级')
      }
      const decision = await resolveUsage(record, runtimeSource)
      if (decision.usesSystemDsh) {
        const install =
          decision.pathRuntime && deps.systemDsh
            ? await deps.systemDsh.detect(decision.pathRuntime.command)
            : null
        if (install?.mode !== 'npm-global') {
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage(systemDshReasonKey(install?.mode))
          )
        }
      }
      // 触发即返回：停/装/重启的编排在 runtime 层，进展经 dsh:version-progress 回推。
      void deps.runtime.upgradeInstance(record)
      return null
    })
  )

  ipcMain.handle(
    DSH_VERSION_IPC.confirmReply,
    (_event, requestId: unknown, accepted: unknown): Promise<IpcResult<null>> =>
      wrap(() => {
        const id = z.uuid().parse(requestId)
        const value = z.boolean().parse(accepted)
        deps.promptBroker.replyConfirm(id, value)
        return null
      })
  )

  ipcMain.handle(
    DSH_VERSION_IPC.confirmList,
    (): Promise<IpcResult<RuntimeConfirmPromptPayload[]>> =>
      // 快照只含 requestId/kind/版本号等非敏感字段；渲染层挂载时补拉，防止错过推送事件。
      wrap(() => deps.promptBroker.listConfirms())
  )
}
