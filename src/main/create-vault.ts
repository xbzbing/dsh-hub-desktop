import { app, safeStorage } from 'electron'
import { join } from 'node:path'
import { createVault } from './vault/vault'
import type { Vault } from './vault/vault'

export interface VaultControl {
  /** 凭据保险库（凭据与会话的落盘入口） */
  vault: Vault
  /** 当前 safeStorage 后端枚举（尚未初始化时为 undefined） */
  safeStorageBackend: () => string | undefined
  /** 订阅可用性首次解析（供降级审计）；已解析时立即回调。返回取消订阅函数。 */
  onSafeStorageResolved: (listener: (available: boolean) => void) => () => void
}

/**
 * safeStorage 装配与凭据保险库初始化。
 *
 * safeStorage 的异步加密器初始化会访问系统钥匙串：可用性不在启动时探测，
 * 而是延迟到第一次真正需要加解密凭据时（首次写入或读取）再解析。
 * 未使用凭据保险库时不会在启动时触碰钥匙串；macOS 未签名包更新后也不会
 * 因可用性探测而弹出钥匙串授权。
 */
export function createVaultControl(dataRoot: string): VaultControl {
  const listeners = new Set<(available: boolean) => void>()
  let availability: boolean | null = null
  let probe: Promise<boolean> | null = null

  const reportAvailability = (value: boolean): void => {
    if (availability !== null) return
    availability = value
    if (!app.isPackaged && process.env.DSH_HUB_E2E_PASSWORD_STORE) {
      // E2E 显式指定了 safeStorage 后端:打印开关是否送达与最终选中的后端,
      // 否则 CI 上「开关已传但保险库仍降级」无法区分是注入丢失还是后端初始化失败;
      // 打包产物(app.isPackaged)不输出该诊断
      console.error(
        '[main] safeStorage 诊断：',
        JSON.stringify({
          switch: app.commandLine.hasSwitch('password-store'),
          value: app.commandLine.getSwitchValue('password-store'),
          available: value,
          backend: safeStorage.getSelectedStorageBackend?.() ?? null,
          dbus: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS)
        })
      )
    }
    for (const listener of [...listeners]) listener(value)
    listeners.clear()
  }

  const resolveAvailability = (): Promise<boolean> => {
    if (availability !== null) return Promise.resolve(availability)
    probe ??= Promise.resolve()
      .then(() => safeStorage.isAsyncEncryptionAvailable())
      .catch(() => false)
    return probe
  }

  const vault = createVault({
    filePath: join(dataRoot, 'vault', 'credentials.json'),
    crypto: {
      isAvailable: resolveAvailability,
      encrypt: async (plain) => (await safeStorage.encryptStringAsync(plain)).toString('base64'),
      decrypt: async (payload) =>
        (await safeStorage.decryptStringAsync(Buffer.from(payload, 'base64'))).result
    },
    // 必须在 vault 提交 availability 并清空磁盘密文之后再通知订阅者，
    // 否则推送出去的快照仍是降级前的旧状态。
    onAvailabilityResolved: reportAvailability
  })
  return {
    vault,
    safeStorageBackend: () => safeStorage.getSelectedStorageBackend?.() ?? undefined,
    onSafeStorageResolved: (listener) => {
      if (availability !== null) {
        listener(availability)
        return () => undefined
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
