import { describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createPluginQueueCompletion } from './plugin-queue-completion'

const operation: PluginOperationSnapshot = {
  operationId: 'queued-B',
  instanceId: 'isolated',
  name: 'B',
  kind: 'upgrade',
  targetVersion: '2.0.0',
  phase: 'done',
  canCancel: false,
  detail: null,
  error: null,
  result: {
    application: 'restart-required',
    hasHostSide: true,
    refreshWarning: 'fresh inventory delayed'
  },
  updatedAt: 'snapshot',
  queuePosition: null
}

describe('queued operation completion feedback', () => {
  it('does not report acceptance, failure, cancellation or legacy direct completion as success', () => {
    const completion = createPluginQueueCompletion(() => null)
    const notify = vi.fn()
    completion.recover(
      [
        { ...operation, phase: 'queued', result: null },
        { ...operation, phase: 'error' },
        { ...operation, phase: 'cancelled' },
        { ...operation, queuePosition: undefined }
      ],
      notify
    )
    expect(notify).not.toHaveBeenCalled()
  })
  it('notifies once across repeated snapshots, reentrancy and remounts, preserving the official result', () => {
    const items = new Map<string, string>()
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value)
      }
    }
    const completion = createPluginQueueCompletion(() => storage)
    const notify = vi.fn((receipt: PluginOperationSnapshot) =>
      completion.recover([receipt], notify)
    )
    completion.recover([operation], notify)
    completion.recover([operation], notify)
    createPluginQueueCompletion(() => storage).recover([operation], notify)
    expect(notify).toHaveBeenCalledExactlyOnceWith(operation)
    expect(notify.mock.calls[0]?.[0].result).toEqual(operation.result)
  })
  it('bounds saved completion receipts without dropping a notification callback failure', () => {
    const items = new Map<string, string>()
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value)
      }
    }
    const completion = createPluginQueueCompletion(() => storage)
    expect(() =>
      completion.recover([operation], () => {
        throw new Error('feedback failure')
      })
    ).toThrow('feedback failure')
    const notify = vi.fn()
    completion.recover([operation], notify)
    expect(notify).toHaveBeenCalledOnce()
    completion.recover(
      Array.from({ length: 600 }, (_, i) => ({ ...operation, operationId: `queue-${i}` })),
      notify
    )
    expect(JSON.parse([...items.values()][0]!).length).toBe(512)
  })
})
