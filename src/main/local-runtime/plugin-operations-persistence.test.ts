import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const faults = vi.hoisted(() => ({ write: false }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      if (faults.write) return Promise.reject(new Error('receipt disk failure'))
      return actual.writeFile(...args)
    }
  }
})
import { createPluginOperations } from './plugin-operations'
import { createPluginUpgradeQueue } from './plugin-upgrade-queue'

let root: string
beforeEach(async () => {
  faults.write = false
  root = await mkdtemp(join(tmpdir(), 'hub-queue-receipts-'))
})
afterEach(async () => {
  faults.write = false
  const target = await realpath(root)
  expect(dirname(target)).toBe(await realpath(tmpdir()))
  expect(basename(target)).toMatch(/^hub-queue-receipts-/)
  await rm(target, { recursive: true, force: true })
})
const result = { hasHostSide: true, application: 'applied' as const }

describe('queued receipt persistence', () => {
  it('failed cancellation persistence still settles and releases admission on shutdown', async () => {
    const operations = createPluginOperations(root)
    const profile = join(root, 'profile')
    const input = {
      name: 'a',
      kind: 'upgrade' as const,
      targetVersion: '2.0.0',
      operationId: randomUUID(),
      intent: 'exact-approval'
    }
    const queued = await operations.createQueued('one', profile, input)
    faults.write = true
    await expect(operations.cancel('one', input.operationId)).rejects.toThrow(
      'receipt disk failure'
    )
    await queued.settled
    expect(await operations.cancel('one', input.operationId)).toEqual({ cancelled: false })
    expect(queued.snapshot.phase).toBe('cancelled')
    await expect(queued.execute(async () => result)).rejects.toThrow(/已提交/)
  })
  it('complete replay binding survives rebuilding; queued origin survives but no operation is executed', async () => {
    const operations = createPluginOperations(root)
    const profile = join(root, 'profile')
    const input = {
      name: 'a',
      kind: 'upgrade' as const,
      targetVersion: '2.0.0',
      operationId: randomUUID(),
      intent: 'exact-approval'
    }
    const queued = await operations.createQueued('one', profile, input)
    const rebuilt = createPluginOperations(root)
    expect(await rebuilt.replayQueued('one', profile, input)).toMatchObject({
      phase: 'error',
      queuePosition: null
    })
    for (const changed of [
      { ...input, name: 'b' },
      { ...input, kind: 'remove' as const },
      { ...input, targetVersion: '3.0.0' }
    ])
      await expect(rebuilt.replayQueued('one', profile, changed)).rejects.toThrow(/同一操作/)
    const work = vi.fn(async () => result)
    await expect(rebuilt.run('one', profile, input, work)).rejects.toThrow(/中断/)
    expect(work).not.toHaveBeenCalled()
    await operations.cancel('one', input.operationId)
    await queued.settled
  })
  it('direct receipts omit queue origin while completed queued receipts retain it after reload', async () => {
    const operations = createPluginOperations(root)
    const profile = join(root, 'profile')
    const input = {
      name: 'a',
      kind: 'upgrade' as const,
      targetVersion: '2.0.0',
      operationId: randomUUID(),
      intent: 'exact-approval'
    }
    await operations.run('one', profile, input, async () => result)
    expect(Object.hasOwn((await operations.list('one'))[0]!, 'queuePosition')).toBe(false)
    const queue = createPluginUpgradeQueue(operations)
    await queue.enqueue('one', profile, { ...input, operationId: randomUUID() }, async () => result)
    await queue.drain()
    const rebuilt = createPluginOperations(root)
    const rows = await rebuilt.list('one')
    expect(Object.hasOwn(rows[0]!, 'queuePosition')).toBe(false)
    expect(rows[1]).toMatchObject({ phase: 'done', queuePosition: null, result })
  })
})
