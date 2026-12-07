import { InstanceStoreError } from '../registry/instance-store'
import { isManagedProfileUnknown } from './plugin-managed-command'
import { pluginMessage } from './plugin-messages'

const writes = new Set<string>()
const reservations = new Map<string, symbol>()
interface Waiter {
  token?: symbol
  claim(): void
  reject(error: Error): void
}
const waiters = new Map<string, Waiter[]>()
export interface PluginWriteFailure {
  quarantined: boolean
  recoveryRequired: boolean
}

/** 等待写窗口到期只说明暂时被占用；调用方应稍后重试，而不是判定执行失败。 */
export class PluginProfileWindowTimeoutError extends InstanceStoreError {
  constructor() {
    super('invalid-state', pluginMessage('main.plugin.queue.previewTimeout'))
  }
}
const failures = new Map<string, Set<(failure: PluginWriteFailure) => void>>()

/** 只有已获准的直接写操作报告失败；只读预览不发送此通知。 */
export function reportPluginWriteFailure(profile: string, failure: PluginWriteFailure): void {
  for (const listener of failures.get(profile) ?? []) listener(failure)
}
export function observePluginWriteFailures(
  profile: string,
  listener: (failure: PluginWriteFailure) => void
): () => void {
  const listeners = failures.get(profile) ?? new Set()
  listeners.add(listener)
  failures.set(profile, listeners)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) failures.delete(profile)
  }
}

function refused(profile: string, token?: symbol): Error | null {
  if (isManagedProfileUnknown(profile))
    return new InstanceStoreError(
      'invalid-state',
      pluginMessage('main.plugin.operation.quarantined')
    )
  if (reservations.has(profile) && reservations.get(profile) !== token)
    return new InstanceStoreError('invalid-state', pluginMessage('main.plugin.operation.busy'))
  return null
}

function release(profile: string): void {
  writes.delete(profile)
  const rows = waiters.get(profile)
  while (rows?.length) {
    const next = rows.shift()!
    const error = refused(profile, next.token)
    if (error) next.reject(error)
    else {
      writes.add(profile)
      next.claim()
      break
    }
  }
  if (!rows?.length) waiters.delete(profile)
}

export function profileOperationBusy(profile: string): boolean {
  return writes.has(profile) || reservations.has(profile)
}

/** 只表示有直接写入正在进行；队列预约不算，预览据此决定是否改用清单快照。 */
export function profileWriteBusy(profile: string): boolean {
  return writes.has(profile)
}

/**
 * 短暂让出给正在收尾的只读清单窗口：只用于已经通过 UI 互斥的直接操作。
 * 返回 false 表示截止时仍有写入或队列预约，调用方仍须按 busy 拒绝。
 */
export async function waitForPluginProfileIdle(profile: string, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  while (profileOperationBusy(profile)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

/** 只由主进程队列持有；token 不进入 IPC 或执行命令参数。 */
export function reservePluginProfile(profile: string): { token: symbol; release(): void } {
  const error = refused(profile)
  if (error) throw error
  const token = Symbol()
  reservations.set(profile, token)
  return {
    token,
    release() {
      if (reservations.get(profile) === token) reservations.delete(profile)
    }
  }
}

/** 既有即时操作仍拒绝忙碌，不排队也不绕过持久隔离。 */
export async function withPluginProfile<T>(profile: string, work: () => Promise<T>): Promise<T> {
  const error = refused(profile)
  if (error) throw error
  if (writes.has(profile))
    throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.operation.busy'))
  writes.add(profile)
  try {
    return await work()
  } finally {
    release(profile)
  }
}

/** 预览与队列 worker 共用 FIFO 窗口；等待有界、可取消，不提前取得运行态 lease。 */
export async function withPluginProfileWindow<T>(
  profile: string,
  token: symbol,
  signal: AbortSignal,
  work: () => Promise<T>,
  waitMs = 30_000
): Promise<T> {
  signal.throwIfAborted()
  const error = refused(profile, token)
  if (error) throw error
  if (!writes.has(profile) && !waiters.get(profile)?.length) writes.add(profile)
  else {
    await new Promise<void>((resolve, reject) => {
      const rows = waiters.get(profile) ?? []
      if (rows.length >= 40) {
        reject(new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.full')))
        return
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', aborted)
        const at = rows.indexOf(waiter)
        if (at >= 0) rows.splice(at, 1)
        if (rows.length === 0) waiters.delete(profile)
      }
      const waiter: Waiter = {
        token,
        claim() {
          cleanup()
          resolve()
        },
        reject(error) {
          cleanup()
          reject(error)
        }
      }
      const aborted = () => waiter.reject(new DOMException('Cancelled', 'AbortError'))
      const timer = setTimeout(() => waiter.reject(new PluginProfileWindowTimeoutError()), waitMs)
      rows.push(waiter)
      waiters.set(profile, rows)
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) aborted()
    })
  }
  try {
    signal.throwIfAborted()
    const currentError = refused(profile, token)
    if (currentError) throw currentError
    return await work()
  } finally {
    release(profile)
  }
}
