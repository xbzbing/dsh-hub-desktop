import { describe, expect, it, vi } from 'vitest'
import {
  profileOperationBusy,
  profileWindowState,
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
      },
      { mutates: false }
    )
    const worker = withPluginProfileWindow(
      profile,
      reservation.token,
      new AbortController().signal,
      async () => {
        order.push('worker')
      },
      { mutates: true }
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
    const cancelled = withPluginProfileWindow(profile, reservation.token, controller.signal, work, {
      mutates: false
    })
    const rejected = expect(cancelled).rejects.toThrow(/Cancel/)
    controller.abort()
    await rejected
    hold.resolve()
    await active
    await withPluginProfileWindow(
      profile,
      reservation.token,
      new AbortController().signal,
      async () => undefined,
      { mutates: false }
    )
    expect(work).not.toHaveBeenCalled()
    reservation.release()
    expect(profileOperationBusy(profile)).toBe(false)
  })

  it('counts every acquired window in epoch and only operations in operationEpoch', async () => {
    const profile = '/fixture-window/epoch'
    const other = '/fixture-window/epoch-other'
    expect(profileWindowState(profile)).toEqual({
      busy: false,
      epoch: 0,
      operationBusy: false,
      operationEpoch: 0
    })

    const hold = deferred(),
      entered = deferred()
    const active = withPluginProfile(profile, async () => {
      entered.resolve()
      await hold.promise
    })
    await entered.promise
    // 操作窗口持有期间：busy 与 operationBusy，epoch 与 operationEpoch 都已前进。
    expect(profileWindowState(profile)).toEqual({
      busy: true,
      epoch: 1,
      operationBusy: true,
      operationEpoch: 1
    })

    // 排队的只读窗口在释放后取得：epoch 再前进，operationEpoch 不变。
    const preview = withPluginProfileWindow(
      profile,
      Symbol(),
      new AbortController().signal,
      async () => undefined,
      { mutates: false }
    )
    hold.resolve()
    await Promise.all([active, preview])
    expect(profileWindowState(profile)).toEqual({
      busy: false,
      epoch: 2,
      operationBusy: false,
      operationEpoch: 1
    })

    // 排队的操作窗口：两者都前进。
    const worker = withPluginProfileWindow(
      profile,
      Symbol(),
      new AbortController().signal,
      async () => undefined,
      { mutates: true }
    )
    await worker
    expect(profileWindowState(profile)).toEqual({
      busy: false,
      epoch: 3,
      operationBusy: false,
      operationEpoch: 2
    })

    // 预约只计入占用：队列在这个 profile 上有状态，但还没有操作窗口。
    const reservation = reservePluginProfile(profile)
    expect(profileWindowState(profile)).toEqual({
      busy: true,
      epoch: 4,
      operationBusy: false,
      operationEpoch: 2
    })
    reservation.release()
    expect(profileWindowState(profile)).toEqual({
      busy: false,
      epoch: 4,
      operationBusy: false,
      operationEpoch: 2
    })

    // 计数按 profile 独立。
    await withPluginProfile(other, async () => undefined)
    expect(profileWindowState(other)).toEqual({
      busy: false,
      epoch: 1,
      operationBusy: false,
      operationEpoch: 1
    })
    expect(profileWindowState(profile).epoch).toBe(4)
  })

  it('a refused acquisition does not advance either counter', async () => {
    const profile = '/fixture-window/refused'
    const hold = deferred(),
      entered = deferred()
    const active = withPluginProfile(profile, async () => {
      entered.resolve()
      await hold.promise
    })
    await entered.promise
    const before = profileWindowState(profile)

    // 同一 profile 已有窗口：直接写被拒，计数不变。
    await expect(withPluginProfile(profile, async () => undefined)).rejects.toThrow(/profile/)
    // 排队等待中的窗口（尚未取得）同样不前进；取消它不会留下计数。
    const controller = new AbortController()
    const queued = withPluginProfileWindow(
      profile,
      Symbol(),
      controller.signal,
      async () => undefined,
      { mutates: true }
    )
    const rejected = expect(queued).rejects.toThrow(/Cancel/)
    expect(profileWindowState(profile)).toEqual(before)
    controller.abort()
    await rejected
    expect(profileWindowState(profile)).toEqual(before)

    // 已有预约时再预约被拒（同步抛错），计数不变。
    const first = reservePluginProfile(profile)
    const reserved = profileWindowState(profile)
    expect(() => reservePluginProfile(profile)).toThrow(/profile/)
    expect(profileWindowState(profile)).toEqual(reserved)
    first.release()

    hold.resolve()
    await active
  })
})
