/**
 * 凭据卡片的策略推导。保持为纯函数，便于测试。
 * 策略快照到达前禁止提交，避免默认值覆盖已保存策略或删除凭据。
 */
import type { VaultPolicy, VaultStatusSnapshot } from '@shared/contracts'

/** 与主进程 DEFAULT_VAULT_POLICY 同口径：新实例默认不保存密码和会话，用户显式勾选后才记住。 */
export const NO_POLICY: VaultPolicy = { rememberPassword: false, rememberSession: false }

/** 快照尚未到达:此时**禁止**任何提交(否则会以兜底值覆盖真实策略) */
export function policyReady(status: VaultStatusSnapshot | null): boolean {
  return status !== null
}

/** 某实例的有效策略;快照未到达时返回兜底值(仅供渲染,不可用于提交) */
export function effectivePolicy(
  status: VaultStatusSnapshot | null,
  instanceId: string
): VaultPolicy {
  return status?.policies[instanceId] ?? NO_POLICY
}

/** 是否可以在该快照下提交策略变更 */
export function canSubmitPolicy(status: VaultStatusSnapshot | null, busy: boolean): boolean {
  return policyReady(status) && !busy
}

/** 该实例是否确实保存了可用密码：仅记住会话不能提供「使用已保存的密码登录」。 */
export function storedPasswordAvailable(
  status: VaultStatusSnapshot | null,
  instanceId: string
): boolean {
  return (
    status !== null &&
    status.policies[instanceId]?.rememberPassword === true &&
    status.rememberedPasswordInstances.includes(instanceId)
  )
}
