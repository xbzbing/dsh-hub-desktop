import { describe, expect, it } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { canQueuePluginUpgrade, pluginQueuePresentation } from './plugin-upgrade-queue-ui'

const operation: PluginOperationSnapshot = {
  operationId: 'A',
  instanceId: 'isolated',
  name: 'A',
  kind: 'upgrade',
  targetVersion: '2.0.0',
  phase: 'preparing',
  canCancel: true,
  detail: null,
  error: null,
  result: null,
  updatedAt: 'snapshot'
}
const queued = (name: string, queuePosition: number): PluginOperationSnapshot => ({
  ...operation,
  name,
  operationId: name,
  phase: 'queued',
  queuePosition
})

describe('plugin queue presentation', () => {
  it('keeps A executing ahead of later B/C queue snapshots and orders them by FIFO position', () => {
    const B = queued('B', 1)
    const C = queued('C', 2)
    const result = pluginQueuePresentation([C, operation, B])
    expect(result.primary).toBe(operation)
    expect(result.ordered.map((item) => item.name)).toEqual(['A', 'B', 'C'])
    expect(result.waiting).toEqual([B, C])
  })
  it('allows resuming after a failure or a changed confirmation, but not after quarantine or shutdown', () => {
    for (const code of ['failure', 'confirmation-changed', 'quarantined', 'shutdown'] as const) {
      const paused: PluginOperationSnapshot = {
        ...queued('B', 1),
        phase: 'paused',
        pauseReason: { code, message: 'safe explanation' }
      }
      expect(pluginQueuePresentation([paused]).canResume).toBe(
        code === 'failure' || code === 'confirmation-changed'
      )
    }
  })
  it('omits terminal history and does not retry failed A when presenting B', () => {
    const B = queued('B', 1)
    const result = pluginQueuePresentation([{ ...operation, phase: 'error' }, B])
    expect(result.primary).toBe(B)
    expect(result.ordered).toEqual([B])
    expect(result.canResume).toBe(false)
  })
})

describe('queue entry admission', () => {
  const input = {
    name: 'B',
    hasCatalog: true,
    profileBusy: true,
    policyBusy: false,
    locked: false,
    operations: [operation]
  }
  it('allows checked B during A while blocking A and already queued B', () => {
    expect(canQueuePluginUpgrade(input)).toBe(true)
    expect(canQueuePluginUpgrade({ ...input, name: 'A' })).toBe(false)
    expect(canQueuePluginUpgrade({ ...input, operations: [operation, queued('B', 1)] })).toBe(false)
  })
  it('requires an existing catalog and retains version-policy guards', () => {
    expect(canQueuePluginUpgrade({ ...input, hasCatalog: false })).toBe(false)
    expect(canQueuePluginUpgrade({ ...input, locked: true })).toBe(false)
    expect(canQueuePluginUpgrade({ ...input, policyBusy: true })).toBe(false)
    expect(canQueuePluginUpgrade({ ...input, profileBusy: false })).toBe(false)
  })
})
