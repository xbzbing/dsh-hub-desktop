/**
 * 运行态租约被拒时的用户文案与诊断日志。
 *
 * 运行中改插件要先用 Hub 自己拉起并进行中的条目证明身份；任一证据不成立就整单拒绝。
 * 这些证据有十余项，因此分两层表达：
 * - 用户只看到一类可执行的结论（`main.plugin.runtime.leaseRejected` 的 `{reason}`）；
 * - 精确判定项（`check`）连同状态、版本、进程号等证据只写主进程日志，供随后排查。
 * 判定项不进 IPC、不进操作快照：文案变化不应改变持久化格式。
 */
import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'

/** 拒绝原因的用户可见类别；每类对应一句可执行的解释。 */
export type PluginLeaseReason =
  | 'notRunning'
  | 'notReady'
  | 'external'
  | 'child'
  | 'entry'
  | 'versionMismatch'
  | 'busy'
  | 'record'
  | 'lease'

type LeaseReasonKey = `main.plugin.lease.reason.${PluginLeaseReason}`

export interface PluginLeaseRejection {
  reason: PluginLeaseReason
  /** 具体未通过的判定项，例如 `entry-not-ready`；只用于日志。 */
  check: string
  /** 受影响实例；包装/执行器层的自检拿不到实例标识时省略，用 `evidence.profile` 代替。 */
  instanceId?: string
  /** 原因句的插值；仅版本不一致这类原因使用。 */
  params?: { running: string; entry: string }
  /** 日志里的结构化证据；不得含凭据。 */
  evidence?: Record<string, string | number | boolean | null | undefined>
}

/**
 * 记录被拒的判定项并返回可抛出的错误。
 *
 * 日志保持单行可 grep：来源标记、判定项、实例标识与证据。
 */
export function rejectPluginLease(rejection: PluginLeaseRejection): InstanceStoreError {
  const { reason, check, instanceId, params, evidence } = rejection
  console.warn(
    '[plugin-lease] rejected check=%s instance=%s evidence=%o',
    check,
    instanceId ?? null,
    evidence ?? {}
  )
  return new InstanceStoreError(
    'invalid-state',
    pluginMessage('main.plugin.runtime.leaseRejected', {
      reason: pluginMessage(`main.plugin.lease.reason.${reason}` as LeaseReasonKey, params)
    })
  )
}
