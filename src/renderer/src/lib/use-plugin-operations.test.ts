import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { isActivePluginOperation, observePluginOperations } from './use-plugin-operations'

const operation: PluginOperationSnapshot = {
  operationId: 'uuid',
  instanceId: 'isolated',
  name: 'p',
  kind: 'upgrade',
  targetVersion: '2.0.0',
  phase: 'preparing',
  canCancel: true,
  detail: null,
  error: null,
  result: null,
  updatedAt: 'snapshot'
}
afterEach(() => vi.useRealTimers())

describe('plugin operation observer', () => {
  it('terminal phases are not active', () => {
    for (const phase of ['done', 'error', 'cancelled'] as const)
      expect(isActivePluginOperation({ ...operation, phase })).toBe(false)
    expect(isActivePluginOperation({ ...operation, phase: 'restoring' })).toBe(true)
    expect(isActivePluginOperation({ ...operation, phase: 'queued' })).toBe(true)
    expect(isActivePluginOperation({ ...operation, phase: 'paused' })).toBe(true)
  })
  it('idle mount queries once without starting a timer', async () => {
    vi.useFakeTimers()
    const query = vi.fn().mockResolvedValue({ ok: true, value: [] })
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError: vi.fn()
    })
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })
  it('polls actual snapshots and stops at terminal state', async () => {
    vi.useFakeTimers()
    const query = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: [operation] })
      .mockResolvedValue({ ok: true, value: [{ ...operation, phase: 'done', canCancel: false }] })
    const onSnapshot = vi.fn()
    const stop = observePluginOperations({ query, pending: false, onSnapshot, onError: vi.fn() })
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(2)
    expect(onSnapshot.mock.calls[1]?.[0][0].phase).toBe('done')
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })
  it('reports a recovered failure on the first snapshot without restarting polling', async () => {
    vi.useFakeTimers()
    const onFailure = vi.fn()
    const failed = { ...operation, phase: 'error', canCancel: false, error: 'interrupted' }
    const query = vi.fn().mockResolvedValue({ ok: true, value: [failed] })
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError: vi.fn(),
      feedback: { instanceId: operation.instanceId, onFailure }
    })
    await vi.runAllTimersAsync()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(failed)
    expect(query).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })
  it('unmount clears timers and ignores delayed responses', async () => {
    vi.useFakeTimers()
    const onSnapshot = vi.fn()
    const query = vi.fn().mockResolvedValue({ ok: true, value: [operation] })
    const stop = observePluginOperations({ query, pending: true, onSnapshot, onError: vi.fn() })
    await Promise.resolve()
    stop()
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('a failed recovery callback does not stop polling a separate active operation', async () => {
    vi.useFakeTimers()
    const failed = { ...operation, operationId: 'feedback-callback-error', phase: 'error' }
    const query = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: [failed, operation] })
      .mockResolvedValue({ ok: true, value: [{ ...operation, phase: 'done' }] })
    const onError = vi.fn()
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError,
      feedback: {
        instanceId: operation.instanceId,
        onFailure: () => {
          throw new Error('feedback unavailable')
        }
      }
    })
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledWith('feedback unavailable')
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })
  it('reports active-to-error transitions only once across concurrent and remounted observers', async () => {
    vi.useFakeTimers()
    const active = { ...operation, operationId: 'active-to-error' }
    const failed = { ...active, phase: 'error', error: 'installation failed', canCancel: false }
    const onFailure = vi.fn()
    const query = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: [active] })
      .mockResolvedValue({ ok: true, value: [failed] })
    const input = {
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError: vi.fn(),
      feedback: { instanceId: operation.instanceId, onFailure }
    }
    const stop = observePluginOperations(input)
    await vi.runAllTimersAsync()
    const stopOther = observePluginOperations(input)
    await vi.runAllTimersAsync()
    stop()
    const stopRemounted = observePluginOperations(input)
    await vi.runAllTimersAsync()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(failed)
    expect(query).toHaveBeenCalledTimes(4)
    stopOther()
    stopRemounted()
  })
  it('ignores a delayed failed snapshot from an unmounted observer', async () => {
    const failed: PluginOperationSnapshot = {
      ...operation,
      operationId: 'stale-failed-snapshot',
      phase: 'error'
    }
    let resolve!: (value: { ok: true; value: (typeof failed)[] }) => void
    const query = () =>
      new Promise<{ ok: true; value: (typeof failed)[] }>((done) => {
        resolve = done
      })
    const onFailure = vi.fn()
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError: vi.fn(),
      feedback: { instanceId: operation.instanceId, onFailure }
    })
    stop()
    resolve({ ok: true, value: [failed] })
    await Promise.resolve()
    expect(onFailure).not.toHaveBeenCalled()
  })
  it('caps active polling and stops on errors without fabricating success', async () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const query = vi.fn().mockResolvedValue({ ok: true, value: [operation] })
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError,
      maxPolls: 3
    })
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(3)
    expect(onError).toHaveBeenLastCalledWith('Operation tracking limit reached')
    stop()
    const badQuery = vi.fn().mockResolvedValue({ ok: false, message: 'disconnected' })
    const onSnapshot = vi.fn()
    const stopError = observePluginOperations({
      query: badQuery,
      pending: true,
      onSnapshot,
      onError
    })
    await vi.runAllTimersAsync()
    expect(badQuery).toHaveBeenCalledTimes(1)
    expect(onSnapshot).not.toHaveBeenCalled()
    expect(onError).toHaveBeenLastCalledWith('disconnected')
    stopError()
  })
  it('resets the finite tracking budget only for actual operation/phase progress', async () => {
    vi.useFakeTimers()
    const snapshots = [
      operation,
      { ...operation, detail: 'more bytes', updatedAt: 'new timestamp' },
      { ...operation, phase: 'installing' },
      { ...operation, phase: 'validating' },
      { ...operation, phase: 'done' }
    ]
    const query = vi.fn().mockImplementation(async () => ({ ok: true, value: [snapshots.shift()] }))
    const onError = vi.fn()
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError,
      maxPolls: 3
    })
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(5)
    expect(onError).not.toHaveBeenCalledWith('Operation tracking limit reached')
    stop()
  })
  it('stops idle paused polling but continues tracking queued work behind active execution', async () => {
    vi.useFakeTimers()
    const paused = { ...operation, phase: 'paused' }
    const queued = { ...operation, operationId: 'B', phase: 'queued' }
    const query = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: [operation, queued] })
      .mockResolvedValueOnce({ ok: true, value: [{ ...operation, phase: 'error' }, paused] })
    const stop = observePluginOperations({
      query,
      pending: false,
      onSnapshot: vi.fn(),
      onError: vi.fn()
    })
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })
})
