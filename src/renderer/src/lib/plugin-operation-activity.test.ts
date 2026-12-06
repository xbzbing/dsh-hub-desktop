import { describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createPluginOperationActivityTracker } from './plugin-operation-activity'

const operation: PluginOperationSnapshot = {
  instanceId: 'instance',
  operationId: 'operation',
  kind: 'upgrade',
  name: 'example-plugin',
  targetVersion: '2.0.0',
  phase: 'preparing',
  canCancel: true,
  detail: null,
  error: null,
  result: null,
  updatedAt: 'initial'
}

describe('plugin operation activity', () => {
  it('does not append an unchanged phase for polling or a new component observer', () => {
    const tracker = createPluginOperationActivityTracker()
    const original = vi.fn()
    const remounted = vi.fn()
    tracker.observe(operation, original)
    tracker.observe({ ...operation, updatedAt: 'polled' }, original)
    tracker.observe(operation, remounted)
    expect(original).toHaveBeenCalledTimes(1)
    expect(remounted).not.toHaveBeenCalled()
  })
  it('records changed phases and detail without conflating instances or operations', () => {
    const tracker = createPluginOperationActivityTracker()
    const notify = vi.fn()
    tracker.observe(operation, notify)
    tracker.observe({ ...operation, phase: 'installing' }, notify)
    tracker.observe({ ...operation, phase: 'installing', detail: 'verified write' }, notify)
    tracker.observe({ ...operation, instanceId: 'other' }, notify)
    tracker.observe({ ...operation, operationId: 'other' }, notify)
    expect(notify).toHaveBeenCalledTimes(5)
  })
  it('bounds retained operation identities', () => {
    const tracker = createPluginOperationActivityTracker()
    const notify = vi.fn()
    for (let index = 0; index < 513; index++) {
      tracker.observe({ ...operation, operationId: `operation-${index}` }, notify)
    }
    tracker.observe({ ...operation, operationId: 'operation-512' }, notify)
    expect(notify).toHaveBeenCalledTimes(513)
    tracker.observe({ ...operation, operationId: 'operation-0' }, notify)
    expect(notify).toHaveBeenCalledTimes(514)
  })
})
