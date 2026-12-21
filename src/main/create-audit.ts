import { join } from 'node:path'
import { createAuditLog } from './audit/audit-log'
import type { AuditEntry, AuditLog } from './audit/audit-log'

/**
 * 放在主进程而不是渲染层:即使没有窗口(后台启动)审计也要完整。
 */
let audit: AuditLog | null = null

export function auditWrite(entry: AuditEntry): void {
  void audit?.write(entry).catch(() => undefined)
}

export interface AuditControlDeps {
  /** 数据根目录（审计目录为 `<dataRoot>/audit`） */
  dataRoot: string
}

/**
 * 审计日志初始化与启动时的归档清理。
 *
 * `vault-unavailable` 由装配层在 safeStorage 可用性首次解析为不可用时写入
 * （可用性是惰性解析的，启动时通常还不知道）。
 */
export function createAudit(deps: AuditControlDeps): AuditLog {
  audit = createAuditLog({ dir: join(deps.dataRoot, 'audit') })
  // 启动时清理过期归档(不阻塞启动)
  void audit.prune().catch((error: unknown) => console.error('[main] 审计归档清理失败：', error))
  return audit
}
