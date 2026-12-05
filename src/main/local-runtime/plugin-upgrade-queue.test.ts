import { describe, expect, it, vi } from 'vitest'
import { createPluginOperations } from './plugin-operations'
import {
  createPluginUpgradeQueue,
  PluginQueueConfirmationChangedError
} from './plugin-upgrade-queue'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const result = { hasHostSide: true, application: 'applied' as const }
const input = (name: string, operationId: string) => ({
  name,
  kind: 'upgrade' as const,
  targetVersion: '2.0.0',
  operationId,
  intent: `${name}:confirmed`
})

describe('main upgrade queue', () => {
  it('A active admits B and C, runs FIFO, and cancellation of B has no work side effects', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred(),
      finished = deferred()
    const profile = '/fixture-queue/fifo'
    const order: string[] = []
    await queue.enqueue('one', profile, input('a', 'a'), async () => {
      order.push('a')
      entered.resolve()
      await hold.promise
      return result
    })
    await entered.promise
    const b = vi.fn(async () => {
      order.push('b')
      return result
    })
    const c = vi.fn(async () => {
      order.push('c')
      finished.resolve()
      return result
    })
    const acceptedB = await queue.enqueue('two', profile, input('b', 'b'), b)
    const acceptedC = await queue.enqueue('two', profile, input('c', 'c'), c)
    expect(acceptedB).toMatchObject({ phase: 'queued', queuePosition: 1 })
    expect(acceptedC).toMatchObject({ phase: 'queued', queuePosition: 2 })
    expect(b).not.toHaveBeenCalled()
    expect(c).not.toHaveBeenCalled()
    await expect(operations.withProfile(profile, async () => undefined)).rejects.toThrow(/profile/)
    expect(await queue.cancel('two', 'b')).toEqual({ cancelled: true })
    hold.resolve()
    await finished.promise
    await queue.drain()
    expect(order).toEqual(['a', 'c'])
    expect(b).not.toHaveBeenCalled()
    expect(operations.busy(profile)).toBe(false)
  })

  it('confirmation changes fail that item and pause later items until explicit resume', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred(),
      nextEntered = deferred()
    const profile = '/fixture-queue/pause'
    await queue.enqueue('one', profile, input('a', 'a'), async () => {
      entered.resolve()
      await hold.promise
      throw new PluginQueueConfirmationChangedError()
    })
    await entered.promise
    const next = vi.fn(async () => {
      nextEntered.resolve()
      return result
    })
    await queue.enqueue('one', profile, input('b', 'b'), next)
    hold.resolve()
    await queue.drain()
    expect(next).not.toHaveBeenCalled()
    expect((await operations.list('one')).find((row) => row.name === 'b')).toMatchObject({
      phase: 'paused',
      pauseReason: { code: 'confirmation-changed' }
    })
    await queue.resume(profile)
    await nextEntered.promise
    await queue.drain()
    expect(next).toHaveBeenCalledOnce()
    expect(operations.busy(profile)).toBe(false)
  })

  it('repeated operation IDs replay acceptance but a changed acknowledgement intent is refused', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred()
    const profile = '/fixture-queue/idempotency'
    const work = vi.fn(async () => {
      entered.resolve()
      await hold.promise
      return result
    })
    await queue.enqueue('one', profile, input('a', 'a'), work)
    await entered.promise
    expect(await queue.enqueue('one', profile, input('a', 'a'), work)).toMatchObject({
      operationId: 'a'
    })
    await expect(
      queue.enqueue('one', profile, { ...input('a', 'a'), intent: 'different-ack' }, work)
    ).rejects.toThrow(/同一操作/)
    hold.resolve()
    await queue.drain()
    expect(work).toHaveBeenCalledOnce()
  })

  it('shutdown stops dispatch and cancels pending items without cancelling a switching writer', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred()
    const profile = '/fixture-queue/shutdown'
    await queue.enqueue('one', profile, input('a', 'a'), async (control) => {
      await control.closeCancellation()
      entered.resolve()
      await hold.promise
      return result
    })
    await entered.promise
    const next = vi.fn(async () => result)
    await queue.enqueue('one', profile, input('b', 'b'), next)
    await queue.stop()
    expect((await operations.list('one')).find((row) => row.name === 'b')?.phase).toBe('cancelled')
    expect((await operations.list('one')).find((row) => row.name === 'a')?.canCancel).toBe(false)
    hold.resolve()
    await queue.drain()
    expect(next).not.toHaveBeenCalled()
    expect(operations.busy(profile)).toBe(false)
    await expect(queue.enqueue('one', profile, input('c', 'c'), next)).rejects.toThrow(/关闭/)
  })
  it('replay compares the complete current target both during and after execution', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred()
    const profile = '/fixture-queue/full-binding'
    const original = input('a', 'full-binding')
    const work = vi.fn(async () => {
      entered.resolve()
      await hold.promise
      return result
    })
    await queue.enqueue('one', profile, original, work)
    await entered.promise
    const changes = [
      { ...original, name: 'different' },
      { ...original, kind: 'remove' as const },
      { ...original, targetVersion: '3.0.0' }
    ]
    for (const changed of changes)
      await expect(queue.enqueue('one', profile, changed, work)).rejects.toThrow(/同一操作/)
    hold.resolve()
    await queue.drain()
    for (const changed of changes)
      await expect(queue.enqueue('one', profile, changed, work)).rejects.toThrow(/同一操作/)
    expect(await queue.enqueue('one', profile, original, work)).toMatchObject({
      phase: 'done',
      result
    })
    expect(work).toHaveBeenCalledOnce()
  })
  it('an earlier delayed admission failure pauses an already accepted later item instead of leaving it stranded', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred(),
      finished = deferred()
    const original = operations.createQueued
    vi.spyOn(operations, 'createQueued').mockImplementation(async (...args) => {
      if (args[2].name === 'a') {
        entered.resolve()
        await hold.promise
        throw new Error('receipt persistence failed')
      }
      return original(...args)
    })
    const profile = '/fixture-queue/failed-admission'
    const first = queue.enqueue('one', profile, input('a', 'failed-a'), async () => result)
    const failure = expect(first).rejects.toThrow('receipt persistence failed')
    await entered.promise
    const next = vi.fn(async () => {
      finished.resolve()
      return result
    })
    await queue.enqueue('one', profile, input('b', 'accepted-b'), next)
    expect(next).not.toHaveBeenCalled()
    hold.resolve()
    await failure
    expect((await operations.list('one'))[0]).toMatchObject({ phase: 'paused', queuePosition: 1 })
    await queue.resume(profile)
    await finished.promise
    await queue.drain()
    expect(next).toHaveBeenCalledOnce()
    expect(operations.busy(profile)).toBe(false)
  })
  it('caps the whole profile at twenty items including the active writer and rejects a duplicate package', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations)
    const hold = deferred(),
      entered = deferred()
    const profile = '/fixture-queue/cap'
    await queue.enqueue('one', profile, input('a', 'cap-a'), async (control) => {
      await control.closeCancellation()
      entered.resolve()
      await hold.promise
      return result
    })
    await entered.promise
    await expect(
      queue.enqueue('one', profile, input('a', 'duplicate-a'), async () => result)
    ).rejects.toThrow(/此插件/)
    for (let i = 1; i < 20; i++)
      await queue.enqueue('one', profile, input(`p-${i}`, `cap-${i}`), async () => result)
    await expect(
      queue.enqueue('one', profile, input('overflow', 'cap-overflow'), async () => result)
    ).rejects.toThrow(/队列已满/)
    await queue.stop()
    hold.resolve()
    await queue.drain()
    expect(operations.busy(profile)).toBe(false)
  })
  it('keeps waiting for a busy write window instead of pausing the queue as a failure', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations, {
      windowWaitMs: 5,
      retryDelayMs: 5,
      maxWindowRetries: 100
    })
    const profile = '/fixture-queue/window-retry'
    const hold = deferred()
    const previewing = queue.withPreview(profile, new AbortController().signal, () => hold.promise)
    const work = vi.fn(async () => result)
    await queue.enqueue('one', profile, input('a', 'retry-a'), work)
    const snapshot = async () => (await operations.list('one')).find((row) => row.name === 'a')
    // 多次等待到期仍只是「忙」，不能被报告成执行失败。
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(await snapshot()).toMatchObject({ phase: 'queued', pauseReason: null })
    expect(work).not.toHaveBeenCalled()
    hold.resolve()
    await previewing
    await queue.drain()
    expect(work).toHaveBeenCalledOnce()
    expect((await snapshot())?.phase).toBe('done')
    expect(operations.busy(profile)).toBe(false)
  })
  it('pauses with a wait-specific reason only after the retry budget runs out', async () => {
    const operations = createPluginOperations()
    const queue = createPluginUpgradeQueue(operations, {
      windowWaitMs: 5,
      retryDelayMs: 5,
      maxWindowRetries: 1
    })
    const profile = '/fixture-queue/window-exhausted'
    const hold = deferred()
    const previewing = queue.withPreview(profile, new AbortController().signal, () => hold.promise)
    const work = vi.fn(async () => result)
    await queue.enqueue('one', profile, input('a', 'wait-a'), work)
    await expect
      .poll(async () => (await operations.list('one')).find((row) => row.name === 'a')?.phase, {
        timeout: 2_000
      })
      .toBe('paused')
    const paused = (await operations.list('one')).find((row) => row.name === 'a')
    expect(paused?.pauseReason?.message).toContain('等待其它插件操作结束超时')
    expect(work).not.toHaveBeenCalled()
    hold.resolve()
    await previewing
    await queue.stop()
    await queue.drain()
  })
})
