import { useEffect, useEffectEvent } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { AckStorage } from './auto-disabled-ack'

const STORAGE_KEY = 'dsh-hub-queue-completion'
const LIMIT = 512

/** Queue success owns separate feedback; direct-operation and failure observers are unchanged. */
export function createPluginQueueCompletion(storage: () => AckStorage | null) {
  const notified = new Set<string>()
  const recover = (
    operations: PluginOperationSnapshot[],
    notify: (operation: PluginOperationSnapshot) => void
  ): void => {
    let saved: string[] = []
    try {
      const value: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '[]')
      if (Array.isArray(value))
        saved = value.filter((key): key is string => typeof key === 'string').slice(-LIMIT)
    } catch {
      // Memory still deduplicates when storage is unavailable.
    }
    for (const operation of operations) {
      if (operation.queuePosition === undefined || operation.phase !== 'done' || !operation.result)
        continue
      const key = JSON.stringify([operation.instanceId, operation.operationId])
      if (notified.has(key) || saved.includes(key)) continue
      // Claim before invoking callbacks, which may synchronously trigger another observer.
      notified.add(key)
      try {
        notify(operation)
      } catch (err) {
        notified.delete(key)
        throw err
      }
      if (notified.size > LIMIT) notified.delete(notified.values().next().value!)
      saved = [...saved, key].slice(-LIMIT)
      try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify(saved))
      } catch {
        // Completion remains acknowledged in this window.
      }
    }
  }
  return { recover }
}

const completion = createPluginQueueCompletion(() => window.localStorage)

export function usePluginQueueCompletion(
  operations: PluginOperationSnapshot[],
  onCompleted: (operation: PluginOperationSnapshot) => void
): void {
  const notify = useEffectEvent(onCompleted)
  useEffect(() => completion.recover(operations, notify), [operations])
}
