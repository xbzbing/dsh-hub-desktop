/**
 * 检查更新与 plugin 写窗口的配合判据（纯函数，无 IPC）。
 *
 * 窗口分两类（见 `PluginProfileWindowState`）：操作窗口（安装 / 升级 / 卸载 / 启用禁用 / 版本锁定 /
 * 队列执行）与只读窗口（确认区元数据预览、队列预约）。两者都会让主进程拒绝期间的检查：
 * - 操作窗口：插件操作优先，整批检查收手；
 * - 只读窗口：整批继续，只是撞上占用的那一次失败不算数。
 */
import type { PluginProfileWindowState } from '@shared/contracts'

/** 某次读取的窗口状态；IPC 失败时为 null（未知，不据此改变决定）。 */
export type ProfileWindowSnapshot = PluginProfileWindowState | null

/** 插件操作是否已抢占本批检查：操作窗口正被占用，或本批开始后取得过操作窗口。 */
export function pluginOperationPreempts(
  start: ProfileWindowSnapshot,
  now: ProfileWindowSnapshot
): boolean {
  if (now === null) return false
  if (now.operationBusy) return true
  return start !== null && now.operationEpoch !== start.operationEpoch
}

/** 这次检查的失败是否可能由窗口占用造成：任何窗口正被占用，或这次检查开始后取得过任何窗口。 */
export function checkFailureInterfered(
  start: ProfileWindowSnapshot,
  now: ProfileWindowSnapshot
): boolean {
  if (now === null) return false
  if (now.busy) return true
  return start !== null && now.epoch !== start.epoch
}

/**
 * 一次被拒绝的检查是否不作数：窗口占用只会以 `invalid-state` 拒绝（profile 忙碌 / 检查期间已变更），
 * `io-error` / `not-found` / `invalid-input` 是真实的检查失败，照常记录。
 * 基线取这次检查发起前读到的状态，只认「这次检查期间」出现的占用。
 */
export function checkRejectionWasOccupancy(
  rejection: { code: string },
  start: ProfileWindowSnapshot,
  now: ProfileWindowSnapshot
): boolean {
  return rejection.code === 'invalid-state' && checkFailureInterfered(start, now)
}
