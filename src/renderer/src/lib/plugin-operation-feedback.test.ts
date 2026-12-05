import { describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createPluginOperationFeedback } from './plugin-operation-feedback'

const operation: PluginOperationSnapshot = {
  operationId: 'operation-1',
  instanceId: 'instance-1',
  name: 'demo-plugin',
  kind: 'upgrade',
  targetVersion: '2.0.0',
  phase: 'error',
  canCancel: false,
  detail: null,
  error: 'installation failed',
  result: null,
  updatedAt: 'snapshot'
}

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void values.set(key, value))
  }
}

describe('plugin operation failure feedback', () => {
  it.each(['install', 'upgrade', 'remove'] as const)(
    'recovers unread %s errors exactly once across observers and renderer reloads',
    (kind) => {
      const storage = memoryStorage()
      const feedback = createPluginOperationFeedback(() => storage)
      const failed = { ...operation, kind }
      const notify = vi.fn()
      feedback.recover(operation.instanceId, [failed], notify)
      feedback.recover(operation.instanceId, [failed], notify)
      createPluginOperationFeedback(() => storage).recover(operation.instanceId, [failed], notify)
      expect(notify).toHaveBeenCalledExactlyOnceWith(failed)
    }
  )

  it('recovers interrupted results on first mount and does not resend after application restart', () => {
    const storage = memoryStorage()
    const interrupted = { ...operation, error: 'previous operation interrupted; verify result' }
    const notify = vi.fn()
    createPluginOperationFeedback(() => storage).recover(
      operation.instanceId,
      [interrupted],
      notify
    )
    createPluginOperationFeedback(() => storage).recover(
      operation.instanceId,
      [interrupted],
      notify
    )
    expect(notify).toHaveBeenCalledExactlyOnceWith(interrupted)
  })

  it('does not mark an in-flight operation read and recovers its failure after renderer reload', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    const notify = vi.fn()
    feedback.begin(operation.instanceId, operation.operationId)
    feedback.recover(operation.instanceId, [{ ...operation, phase: 'preparing' }], notify)
    feedback.recover(operation.instanceId, [operation], notify)
    expect(notify).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
    const reloaded = createPluginOperationFeedback(() => storage)
    reloaded.recover(operation.instanceId, [{ ...operation, phase: 'installing' }], notify)
    expect(storage.setItem).not.toHaveBeenCalled()
    reloaded.recover(operation.instanceId, [operation], notify)
    expect(notify).toHaveBeenCalledExactlyOnceWith(operation)
  })

  it('keeps foreground dialog/log and background closure feedback exclusive until acknowledged', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    const release = feedback.begin(operation.instanceId, operation.operationId)
    const recovery = vi.fn()
    // A new card observer may see error before the original IPC await resumes.
    feedback.recover(operation.instanceId, [operation], recovery)
    feedback.recover(operation.instanceId, [operation], recovery)
    expect(recovery).not.toHaveBeenCalled()
    const foregroundFeedback = vi.fn()
    foregroundFeedback()
    feedback.acknowledge(operation.instanceId, operation.operationId)
    release()
    feedback.recover(operation.instanceId, [operation], recovery)
    createPluginOperationFeedback(() => storage).recover(
      operation.instanceId,
      [operation],
      recovery
    )
    expect(foregroundFeedback).toHaveBeenCalledTimes(1)
    expect(recovery).not.toHaveBeenCalled()
  })

  it('releases abandoned feedback ownership without silently acknowledging an error', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    const release = feedback.begin(operation.instanceId, operation.operationId)
    const notify = vi.fn()
    feedback.recover(operation.instanceId, [operation], notify)
    release()
    feedback.recover(operation.instanceId, [operation], notify)
    expect(notify).toHaveBeenCalledExactlyOnceWith(operation)
  })

  it('an old owner release cannot clear a later owner of the same operation', () => {
    const feedback = createPluginOperationFeedback(() => null)
    const releaseOld = feedback.begin(operation.instanceId, operation.operationId)
    const releaseNew = feedback.begin(operation.instanceId, operation.operationId)
    releaseOld()
    const notify = vi.fn()
    feedback.recover(operation.instanceId, [operation], notify)
    expect(notify).not.toHaveBeenCalled()
    releaseNew()
    feedback.recover(operation.instanceId, [operation], notify)
    expect(notify).toHaveBeenCalledExactlyOnceWith(operation)
  })

  it('isolates acknowledgements and ownership by instance and operation ID', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    feedback.begin(operation.instanceId, operation.operationId)
    const otherInstance = { ...operation, instanceId: 'instance-2' }
    const otherOperation = { ...operation, operationId: 'operation-2' }
    const notify = vi.fn()
    feedback.recover(operation.instanceId, [operation, otherInstance, otherOperation], notify)
    expect(notify).toHaveBeenCalledExactlyOnceWith(otherOperation)
    feedback.recover(otherInstance.instanceId, [otherInstance], notify)
    const reloaded = createPluginOperationFeedback(() => storage)
    reloaded.recover(operation.instanceId, [operation, otherOperation], notify)
    reloaded.recover(otherInstance.instanceId, [otherInstance], notify)
    expect(notify.mock.calls.map(([snapshot]) => snapshot)).toEqual([
      otherOperation,
      otherInstance,
      operation
    ])
  })

  it('never reports active, successful or cancelled snapshots as failures', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    const notify = vi.fn()
    for (const phase of ['preparing', 'installing', 'restoring', 'done', 'cancelled'] as const)
      feedback.recover(operation.instanceId, [{ ...operation, phase }], notify)
    expect(notify).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it.each(['not json', '{}', '[false, null, 42]'])(
    'treats damaged acknowledgement storage %s as unread',
    (raw) => {
      const storage = memoryStorage()
      storage.getItem.mockReturnValue(raw)
      const notify = vi.fn()
      const feedback = createPluginOperationFeedback(() => storage)
      feedback.recover(operation.instanceId, [operation], notify)
      feedback.recover(operation.instanceId, [operation], notify)
      expect(notify).toHaveBeenCalledExactlyOnceWith(operation)
    }
  )

  it('unavailable storage still reports once per renderer and does not hide failure after reload', () => {
    const storage = {
      getItem: () => {
        throw new Error('disabled')
      },
      setItem: () => {
        throw new Error('quota')
      }
    }
    const notify = vi.fn()
    const feedback = createPluginOperationFeedback(() => storage)
    feedback.recover(operation.instanceId, [operation], notify)
    feedback.recover(operation.instanceId, [operation], notify)
    expect(notify).toHaveBeenCalledTimes(1)
    createPluginOperationFeedback(() => storage).recover(operation.instanceId, [operation], notify)
    expect(notify).toHaveBeenCalledTimes(2)
    const inaccessible = createPluginOperationFeedback(() => {
      throw new Error('SecurityError')
    })
    inaccessible.recover(operation.instanceId, [operation], notify)
    inaccessible.recover(operation.instanceId, [operation], notify)
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it('does not persist error, plugin spec, credential or result text', () => {
    const storage = memoryStorage()
    const sensitive = { ...operation, name: 'private-package', error: 'Cookie=secret-token' }
    createPluginOperationFeedback(() => storage).recover(operation.instanceId, [sensitive], vi.fn())
    expect(storage.setItem).toHaveBeenCalledTimes(1)
    const [key, raw] = storage.setItem.mock.calls[0]!
    expect(key).toContain(operation.instanceId)
    expect(JSON.parse(raw)).toEqual([operation.operationId])
    expect(raw).not.toMatch(/private-package|Cookie|secret-token|2\.0\.0|snapshot/)
  })

  it('acknowledges only after successful notification and guards reentrant observers', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    const notify = vi.fn(() => {
      throw new Error('feedback unavailable')
    })
    expect(() => feedback.recover(operation.instanceId, [operation], notify)).toThrow(
      'feedback unavailable'
    )
    expect(storage.setItem).not.toHaveBeenCalled()
    const nested = vi.fn()
    feedback.recover(operation.instanceId, [operation], () => {
      feedback.recover(operation.instanceId, [operation], nested)
    })
    expect(nested).not.toHaveBeenCalled()
    feedback.recover(operation.instanceId, [operation], nested)
    expect(nested).not.toHaveBeenCalled()
  })

  it('bounds persisted acknowledgements without losing deduplication for the current 20 receipts', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    for (let index = 0; index < 120; index++)
      feedback.acknowledge(operation.instanceId, `operation-${index}`)
    const saved: string[] = JSON.parse([...storage.values.values()][0]!)
    expect(saved).toHaveLength(100)
    const current = Array.from({ length: 20 }, (_, index) => ({
      ...operation,
      operationId: `operation-${100 + index}`
    }))
    const notify = vi.fn()
    createPluginOperationFeedback(() => storage).recover(operation.instanceId, current, notify)
    expect(notify).not.toHaveBeenCalled()
  })

  it('bounds the window fallback cache and retains the current 20 receipts when storage is disabled', () => {
    const feedback = createPluginOperationFeedback(() => null)
    for (let index = 0; index < 120; index++)
      feedback.acknowledge(operation.instanceId, `operation-${index}`)
    const notify = vi.fn()
    feedback.recover(
      operation.instanceId,
      Array.from({ length: 20 }, (_, index) => ({
        ...operation,
        operationId: `operation-${100 + index}`
      })),
      notify
    )
    expect(notify).not.toHaveBeenCalled()
    feedback.recover(operation.instanceId, [{ ...operation, operationId: 'operation-0' }], notify)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('truncates oversized storage while preserving recent valid acknowledgements', () => {
    const storage = memoryStorage()
    storage.getItem.mockReturnValue(
      JSON.stringify(Array.from({ length: 1000 }, (_, index) => `old-${index}`))
    )
    const feedback = createPluginOperationFeedback(() => storage)
    feedback.acknowledge(operation.instanceId, operation.operationId)
    expect(JSON.parse(storage.setItem.mock.calls[0]![1])).toHaveLength(100)
    const notify = vi.fn()
    feedback.recover(operation.instanceId, [{ ...operation, operationId: 'old-999' }], notify)
    expect(notify).not.toHaveBeenCalled()
  })

  it('a broken feedback callback does not prevent independent failures from being reported', () => {
    const storage = memoryStorage()
    const feedback = createPluginOperationFeedback(() => storage)
    const second = { ...operation, operationId: 'operation-2' }
    const notify = vi.fn((snapshot: PluginOperationSnapshot) => {
      if (snapshot === operation) throw new Error('feedback unavailable')
    })
    expect(() => feedback.recover(operation.instanceId, [operation, second], notify)).toThrow(
      'feedback unavailable'
    )
    expect(notify.mock.calls.map(([snapshot]) => snapshot)).toEqual([operation, second])
    expect(JSON.parse(storage.setItem.mock.calls[0]![1])).toEqual([second.operationId])
  })
  it('bounds the instance cache while persisted acknowledgements still prevent resending', () => {
    const storage = memoryStorage()
    const persisted = createPluginOperationFeedback(() => storage)
    const fallback = createPluginOperationFeedback(() => null)
    for (let index = 0; index < 101; index++) {
      persisted.acknowledge(`instance-${index}`, operation.operationId)
      fallback.acknowledge(`instance-${index}`, operation.operationId)
    }
    const old = { ...operation, instanceId: 'instance-0' }
    const notify = vi.fn()
    persisted.recover(old.instanceId, [old], notify)
    expect(notify).not.toHaveBeenCalled()
    fallback.recover('instance-100', [{ ...operation, instanceId: 'instance-100' }], notify)
    expect(notify).not.toHaveBeenCalled()
    fallback.recover(old.instanceId, [old], notify)
    expect(notify).toHaveBeenCalledExactlyOnceWith(old)
  })
})
