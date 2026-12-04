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
})
