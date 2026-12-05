import { describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createPluginQueueIntents, type PluginQueueIntent } from './plugin-queue-intents'

const intent: PluginQueueIntent = {
  instanceId: 'isolated',
  name: 'B',
  version: '2.0.0',
  registry: 'npmjs',
  state: 'pending',
  input: {
    approvalId: 'opaque',
    operationId: 'intent-B',
    securityAcknowledged: true,
    compatibilityAcknowledged: false
  }
}
describe('uncertain queue submission registry', () => {
  it('retains the original opaque input and ID when closed and reopened without blocking other plugins', () => {
    const tracker = createPluginQueueIntents()
    expect(tracker.reserve(intent)).toBe(true)
    tracker.update('isolated', 'B', 'unknown')
    expect(tracker.get('isolated', 'B')).toEqual({ ...intent, state: 'unknown' })
    expect(
      tracker.reserve({ ...intent, input: { ...intent.input, operationId: 'second-intent' } })
    ).toBe(false)
    expect(tracker.reserve({ ...intent, name: 'C' })).toBe(true)
  })
  it('does not evict unresolved work at the finite session cap', () => {
    const tracker = createPluginQueueIntents(2)
    tracker.reserve(intent)
    tracker.reserve({ ...intent, name: 'C' })
    expect(tracker.reserve({ ...intent, name: 'D' })).toBe(false)
    expect(tracker.list('isolated')).toHaveLength(2)
  })
  it('only hands matching observed receipts to the operation observer, never infers an absent receipt', () => {
    const tracker = createPluginQueueIntents()
    tracker.reserve(intent)
    tracker.observe([])
    expect(tracker.get('isolated', 'B')).toBeDefined()
    const snapshot = {
      operationId: 'another-intent',
      instanceId: 'isolated',
      name: 'B'
    } as PluginOperationSnapshot
    tracker.observe([snapshot])
    expect(tracker.get('isolated', 'B')).toBeDefined()
    tracker.observe([{ ...snapshot, operationId: intent.input.operationId }])
    expect(tracker.get('isolated', 'B')).toBeUndefined()
  })
  it('publishes stable snapshots and releases definite rejection guards', () => {
    const tracker = createPluginQueueIntents()
    const listener = vi.fn()
    const stop = tracker.subscribe(listener)
    tracker.reserve(intent)
    expect(tracker.list('isolated')).toBe(tracker.list('isolated'))
    tracker.release('isolated', 'B')
    expect(listener).toHaveBeenCalledTimes(2)
    expect(tracker.list('isolated')).toEqual([])
    stop()
  })
})
