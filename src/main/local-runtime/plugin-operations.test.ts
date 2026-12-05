import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPluginOperations } from './plugin-operations'
import { ManagedPluginCommandError } from './plugin-managed-command'

const result = { hasHostSide: true, application: 'restart-required' as const }
const intent = { name: 'demo-plugin', kind: 'upgrade' as const, targetVersion: '1.2.0' }

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('plugin operations', () => {
  it('共享 profile 拒绝并发写，不同 profile 可以继续', async () => {
    const operations = createPluginOperations()
    const entered = deferred(),
      release = deferred()
    const first = operations.run('one', '/profile/shared', intent, async () => {
      entered.resolve()
      await release.promise
      return result
    })
    await entered.promise
    const competing = vi.fn(async () => result)
    await expect(operations.run('two', '/profile/shared', intent, competing)).rejects.toThrow(
      '正在进行插件操作'
    )
    expect(competing).not.toHaveBeenCalled()
    await expect(operations.run('two', '/profile/other', intent, competing)).resolves.toEqual(
      result
    )
    release.resolve()
    await first
    expect(operations.busy('/profile/shared')).toBe(false)
  })

  it('准备区取消等待执行器结束才确认，不会提前释放 profile', async () => {
    const operations = createPluginOperations()
    const entered = deferred(),
      settle = deferred()
    const running = operations.run('one', '/profile/cancel', intent, async (control) => {
      entered.resolve()
      await settle.promise
      control.checkCancelled()
      return result
    })
    const rejected = expect(running).rejects.toThrow('取消')
    await entered.promise
    const id = (await operations.list('one'))[0]!.operationId
    let answered = false
    const cancellation = operations.cancel('one', id).then((value) => {
      answered = true
      return value
    })
    await Promise.resolve()
    expect(answered).toBe(false)
    expect(operations.busy('/profile/cancel')).toBe(true)
    settle.resolve()
    await rejected
    expect(await cancellation).toEqual({ cancelled: true })
    expect((await operations.list('one'))[0]?.phase).toBe('cancelled')
  })

  it('进入切换区拒绝取消，读取回执不会重复执行', async () => {
    const operations = createPluginOperations()
    const entered = deferred(),
      release = deferred()
    const running = operations.run('one', '/profile/switch', intent, async (control) => {
      await control.setPhase('stopping', '停止托管实例')
      entered.resolve()
      await release.promise
      return result
    })
    await entered.promise
    const id = (await operations.list('one'))[0]!.operationId
    expect(await operations.cancel('one', id)).toEqual({ cancelled: false })
    expect(await operations.cancel('other', id)).toEqual({ cancelled: false })
    release.resolve()
    await running
    const work = vi.fn(async () => result)
    expect(
      await operations.run('one', '/profile/switch', { ...intent, operationId: id }, work)
    ).toEqual(result)
    expect(work).not.toHaveBeenCalled()
    await expect(
      operations.run(
        'one',
        '/profile/switch',
        { ...intent, targetVersion: '2.0.0', operationId: id },
        work
      )
    ).rejects.toThrow('不同的插件目标')
  })

  it('失败回执脱敏且不会把恢复失败记为成功', async () => {
    const operations = createPluginOperations()
    await expect(
      operations.run('one', '/profile/fail', intent, async (control) => {
        await control.setPhase('restoring')
        throw new Error('恢复失败 token=secret password=private')
      })
    ).rejects.toThrow('恢复失败')
    const snapshot = (await operations.list('one'))[0]!
    expect(snapshot.phase).toBe('error')
    expect(snapshot.error).not.toContain('secret')
    expect(snapshot.error).not.toContain('private')
    expect(snapshot.result).toBeNull()
    expect(operations.busy('/profile/fail')).toBe(false)
  })

  it('操作快照与内部状态隔离，历史有界', async () => {
    const operations = createPluginOperations()
    for (let i = 0; i < 24; i++)
      await operations.run('one', '/profile/history', intent, async () => result)
    const list = await operations.list('one')
    expect(list).toHaveLength(20)
    list[0]!.phase = 'error'
    expect((await operations.list('one'))[0]!.phase).toBe('done')
  })

  it('abort 后未知 managed-protocol 仍是 error，不假报取消成功', async () => {
    const operations = createPluginOperations()
    const entered = deferred(),
      settle = deferred()
    const error = new ManagedPluginCommandError(
      'managed-protocol',
      '子进程结果未确认，需核对实际 profile 状态'
    )
    const running = operations.run(
      'protocol-instance',
      '/profile/protocol-abort',
      intent,
      async (control) => {
        entered.resolve()
        await settle.promise
        expect(control.signal.aborted).toBe(true)
        throw error
      }
    )
    const outcome = running.then(
      () => null,
      (failure) => failure
    )
    await entered.promise
    const snapshot = (await operations.list('protocol-instance'))[0]
    if (!snapshot) throw new Error('准备区必须记录操作回执')
    let cancellationAnswered = false
    const cancellation = operations
      .cancel('protocol-instance', snapshot.operationId)
      .then((value) => {
        cancellationAnswered = true
        return value
      })
    await Promise.resolve()
    try {
      expect(cancellationAnswered).toBe(false)
      expect(operations.busy('/profile/protocol-abort')).toBe(true)
    } finally {
      settle.resolve()
    }
    expect(await outcome).toBe(error)
    expect(await cancellation).toEqual({ cancelled: false })
    expect((await operations.list('protocol-instance'))[0]).toMatchObject({
      phase: 'error',
      canCancel: false,
      result: null,
      error: '子进程结果未确认，需核对实际 profile 状态'
    })
  })
})

describe('persistent plugin operation identity', () => {
  let dataRoot: string
  beforeEach(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'hub-plugin-operations-'))
  })
  afterEach(async () => {
    const target = await realpath(dataRoot)
    expect(dirname(target)).toBe(await realpath(tmpdir()))
    expect(basename(target)).toBe(basename(dataRoot))
    expect(basename(target)).toMatch(/^hub-plugin-operations-/)
    await rm(target, { recursive: true, force: true })
  })

  it('同一 UUID 不得由其它实例复用，重建控制器也不能绕过持久认领', async () => {
    const operations = createPluginOperations(dataRoot)
    const profile = join(dataRoot, 'profile')
    const request = { ...intent, operationId: 'dc2b5b96-9a8c-4b5e-8a7a-37d4e5d69547' }
    await operations.run('first', profile, request, async () => result)
    const work = vi.fn(async () => result)
    for (const controller of [operations, createPluginOperations(dataRoot)]) {
      await expect(controller.run('second', profile, request, work)).rejects.toMatchObject({
        code: 'invalid-state'
      })
    }
    expect(work).not.toHaveBeenCalled()
  })

  it('未知结果落盘后重建控制器仍拒绝重发，不执行第二次写入', async () => {
    const operations = createPluginOperations(dataRoot)
    const profile = join(dataRoot, 'profile')
    const request = { ...intent, operationId: 'dc2b5b96-9a8c-4b5e-8a7a-37d4e5d69547' }
    await expect(
      operations.run('first', profile, request, async () => {
        throw new ManagedPluginCommandError('managed-protocol', 'operation outcome unknown')
      })
    ).rejects.toThrow('operation outcome unknown')
    const restored = createPluginOperations(dataRoot)
    const work = vi.fn(async () => result)
    await expect(restored.run('first', profile, request, work)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect((await restored.list('first'))[0]).toMatchObject({ phase: 'error', result: null })
    expect(work).not.toHaveBeenCalled()
  })

  it('未结束的持久回执恢复为中断，不能以相同 UUID 启动新写入', async () => {
    const operations = createPluginOperations(dataRoot)
    const profile = join(dataRoot, 'profile')
    const request = { ...intent, operationId: 'dc2b5b96-9a8c-4b5e-8a7a-37d4e5d69547' }
    const entered = deferred()
    const release = deferred()
    const running = operations.run('first', profile, request, async () => {
      entered.resolve()
      await release.promise
      return result
    })
    await entered.promise
    try {
      const restored = createPluginOperations(dataRoot)
      const work = vi.fn(async () => result)
      const snapshot = (await restored.list('first'))[0]
      expect(snapshot).toMatchObject({ phase: 'error', canCancel: false, result: null })
      expect(snapshot?.error).toContain('被中断')
      release.resolve()
      await running
      expect(operations.busy(profile)).toBe(false)
      await expect(restored.run('first', profile, request, work)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      expect(work).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await running
    }
  })
})
