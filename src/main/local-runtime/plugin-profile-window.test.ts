import { describe, expect, it, vi } from 'vitest'
import {
  profileOperationBusy,
  reservePluginProfile,
  withPluginProfile,
  withPluginProfileWindow
} from './plugin-profile-window'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('plugin profile windows', () => {
  it('reservation blocks unrelated writes but permits its own FIFO preview and worker windows', async () => {
    const profile = '/fixture-window/serial'
    const hold = deferred(),
      entered = deferred()
    const active = withPluginProfile(profile, async () => {
      entered.resolve()
      await hold.promise
    })
    await entered.promise
    const reservation = reservePluginProfile(profile)
    const order: string[] = []
    const preview = withPluginProfileWindow(
      profile,
      reservation.token,
      new AbortController().signal,
      async () => {
        order.push('preview')
      }
    )
    const worker = withPluginProfileWindow(
      profile,
      reservation.token,
      new AbortController().signal,
      async () => {
        order.push('worker')
      }
    )
    await expect(withPluginProfile(profile, async () => undefined)).rejects.toThrow(/profile/)
    expect(order).toEqual([])
    hold.resolve()
    await Promise.all([active, preview, worker])
    expect(order).toEqual(['preview', 'worker'])
    reservation.release()
    expect(profileOperationBusy(profile)).toBe(false)
  })

  it('a cancelled waiter never enters and does not prevent the next window', async () => {
    const profile = '/fixture-window/cancel'
    const hold = deferred(),
      entered = deferred()
    const active = withPluginProfile(profile, async () => {
      entered.resolve()
      await hold.promise
    })
    await entered.promise
    const reservation = reservePluginProfile(profile)
    const controller = new AbortController()
    const work = vi.fn(async () => undefined)
    const cancelled = withPluginProfileWindow(profile, reservation.token, controller.signal, work)
    const rejected = expect(cancelled).rejects.toThrow(/Cancel/)
    controller.abort()
    await rejected
    hold.resolve()
    await active
    await withPluginProfileWindow(
      profile,
      reservation.token,
      new AbortController().signal,
      async () => undefined
    )
    expect(work).not.toHaveBeenCalled()
    reservation.release()
    expect(profileOperationBusy(profile)).toBe(false)
  })
})
