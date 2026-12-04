import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createLocalRuntime,
  type LocalRuntimeManager,
  type LocalRuntimeOptions
} from './local-runtime'
import {
  localInstance,
  makeFakeChild,
  makeFakeInstaller,
  readyLine,
  waitForStatus
} from './local-runtime.testkit'
import type { FakeChild } from './local-runtime.testkit'
import type { LocalInstance } from '@shared/contracts'
import { canonicalProfilePath } from './profile-path'

const processState = vi.hoisted(() => ({
  waitExit: vi.fn(async () => true),
  drain: vi.fn(async () => true),
  quarantine: vi.fn<(profile: string) => boolean>(() => false),
  killTree: vi.fn(async (child: FakeChild) => {
    child.emit('exit', 0, 'SIGKILL')
    return true
  })
}))

vi.mock('../transport/spawn', async (importActual) => ({
  ...(await importActual<typeof import('../transport/spawn')>()),
  killProcessGroup: (child: FakeChild, signal: NodeJS.Signals) => child.kill(signal),
  killProcessTreeAndWait: processState.killTree,
  waitForProcessExit: processState.waitExit
}))

vi.mock('../transport/process-tree', async (importActual) => ({
  ...(await importActual<typeof import('../transport/process-tree')>()),
  waitForProcessGroupDrain: processState.drain
}))

vi.mock('./plugin-managed-command', () => ({
  isManagedProfileQuarantined: processState.quarantine
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let dataRoot: string
const managers: LocalRuntimeManager[] = []

beforeEach(async () => {
  processState.waitExit.mockReset().mockResolvedValue(true)
  processState.drain.mockReset().mockResolvedValue(true)
  processState.quarantine.mockReset().mockReturnValue(false)
  processState.killTree.mockReset().mockImplementation(async (child: FakeChild) => {
    child.emit('exit', 0, 'SIGKILL')
    return true
  })
  dataRoot = await mkdtemp(join(tmpdir(), 'hub-runtime-lease-'))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await Promise.all(managers.splice(0).map((manager) => manager.stopAll()))
  expect(dirname(resolve(dataRoot))).toBe(resolve(tmpdir()))
  await rm(dataRoot, { recursive: true, force: true })
})

function harness(
  overrides: Partial<LocalRuntimeOptions> = {},
  instanceOverrides: Partial<LocalInstance> = {}
) {
  const instance = localInstance(instanceOverrides)
  const records = new Map([[instance.id, instance]])
  const children: FakeChild[] = []
  const spawn = vi.fn(() => {
    const child = makeFakeChild({ pid: 999_800 - children.length })
    child.kill = vi.fn((signal: NodeJS.Signals) => {
      child.killCall.push(signal)
      child.emit('exit', 0, signal)
      return true
    }) as never
    children.push(child)
    return child
  })
  const installer = makeFakeInstaller()
  const manager = createLocalRuntime({
    installer,
    store: { get: async (id) => records.get(id) ?? null, update: async () => instance },
    dataRoot,
    homeDir: () => dataRoot,
    spawnImpl: spawn,
    pathProbe: { probe: async () => ({ command: '/fake/dsh', version: '9.9.9' }) },
    resolveNode: () => '/fake/node',
    probe: async () => true,
    portProbe: async () => true,
    loginPath: async () => null,
    shellEnv: async () => null,
    stopGraceMs: 1,
    drainTimeoutMs: 1,
    readyTimeoutMs: 1_000,
    stopAllDrainMs: 100,
    ...overrides
  })
  managers.push(manager)
  const boot = async (record = instance) => {
    const count = children.length + 1
    const starting = manager.start(record)
    await vi.waitFor(() => expect(children.length).toBe(count))
    children.at(-1)?.stdout.write(readyLine())
    await starting
    expect(manager.statusOf(record.id)?.status).toBe('running')
  }
  return { instance, records, manager, children, spawn, installer, boot }
}

describe('插件更新运行时租约', () => {
  it('从未启动的实例也持有租约，阻止所有新启动入口并幂等释放', async () => {
    const h = harness()
    const onStopping = vi.fn()
    const release = await h.manager.preparePluginUpdate(h.instance.id, false, onStopping)
    expect(onStopping).not.toHaveBeenCalled()
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(h.manager.upgradeInstance(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    await expect(h.manager.preparePluginUpdate(h.instance.id, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.spawn).not.toHaveBeenCalled()
    release()
    const releaseNext = await h.manager.preparePluginUpdate(h.instance.id, false)
    release()
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    releaseNext()
    await h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
  })

  it('外部接管拒绝租约，不断开接管或触碰外部进程', async () => {
    const h = harness()
    await h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
    const onStopping = vi.fn()
    await expect(
      h.manager.preparePluginUpdate(h.instance.id, true, onStopping)
    ).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.manager.statusOf(h.instance.id)?.runtimeSource).toBe('external')
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('running')
    expect(onStopping).not.toHaveBeenCalled()
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it('运行中未允许停止时拒绝，不发停止信号', async () => {
    const h = harness()
    await h.boot()
    await expect(h.manager.preparePluginUpdate(h.instance.id, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('running')
  })

  it.skipIf(process.platform === 'win32')(
    '只有进程树排空后才返回租约，等待期间禁止再启动',
    async () => {
      const h = harness()
      await h.boot()
      const drained = deferred<boolean>()
      processState.drain.mockImplementationOnce(() => drained.promise)
      const onStopping = vi.fn()
      let acquired = false
      const preparing = h.manager
        .preparePluginUpdate(h.instance.id, true, onStopping)
        .then((release) => {
          acquired = true
          return release
        })
      await vi.waitFor(() => expect(onStopping).toHaveBeenCalledOnce())
      await vi.waitFor(() => expect(processState.drain).toHaveBeenCalled())
      expect(acquired).toBe(false)
      await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
      drained.resolve(true)
      const release = await preparing
      expect(h.manager.statusOf(h.instance.id)?.status).toBe('stopped')
      release()
    }
  )

  it.skipIf(process.platform === 'win32')(
    '无法排空时即使普通stop已发布stopped也拒绝更新，重试仍核定旧进程树',
    async () => {
      const h = harness()
      await h.boot()
      processState.drain.mockResolvedValue(false)
      const work = vi.fn()
      await expect(
        h.manager.preparePluginUpdate(h.instance.id, true).then(work)
      ).rejects.toMatchObject({ code: 'invalid-state' })
      expect(h.manager.statusOf(h.instance.id)?.status).toBe('stopped')
      expect(work).not.toHaveBeenCalled()
      await expect(h.manager.preparePluginUpdate(h.instance.id, false)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      processState.drain.mockResolvedValue(true)
      const release = await h.manager.preparePluginUpdate(h.instance.id, false)
      release()
    }
  )

  it.skipIf(process.platform === 'win32')(
    '直接子进程未确认退出时拒绝，即使进程组探测返回已排空',
    async () => {
      const h = harness()
      await h.boot()
      h.children[0]!.kill = vi.fn(() => true)
      processState.waitExit.mockResolvedValue(false)
      await expect(h.manager.preparePluginUpdate(h.instance.id, true)).rejects.toMatchObject({
        code: 'invalid-state'
      })
    }
  )

  it('在环境解析await期间取消启动，租约等任务排空且没有迟到spawn', async () => {
    const entered = deferred<void>()
    const environment = deferred<Map<string, string> | null>()
    const h = harness({
      shellEnv: async () => {
        entered.resolve()
        return environment.promise
      }
    })
    const starting = h.manager.start(h.instance)
    await entered.promise
    let acquired = false
    const preparing = h.manager.preparePluginUpdate(h.instance.id, true).then((release) => {
      acquired = true
      return release
    })
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    expect(acquired).toBe(false)
    environment.resolve(null)
    const release = await preparing
    await starting
    expect(h.spawn).not.toHaveBeenCalled()
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('stopped')
    release()
  })

  it('等已进入beforeSpawn的任务结束，避免租约返回后该任务改写profile', async () => {
    const entered = deferred<void>()
    const finished = deferred<void>()
    const h = harness({
      beforeSpawn: async () => {
        entered.resolve()
        await finished.promise
      }
    })
    const starting = h.manager.start(h.instance)
    await entered.promise
    let acquired = false
    const preparing = h.manager.preparePluginUpdate(h.instance.id, true).then((release) => {
      acquired = true
      return release
    })
    await expect(
      h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    expect(acquired).toBe(false)
    finished.resolve()
    const release = await preparing
    await starting
    expect(h.spawn).not.toHaveBeenCalled()
    release()
  })

  it('启动任务排空超时释放租约，但取消代仍阻止旧任务迟到spawn', async () => {
    const entered = deferred<void>()
    const finished = deferred<void>()
    const h = harness({
      beforeSpawn: async () => {
        entered.resolve()
        await finished.promise
      },
      stopAllDrainMs: 10
    })
    const starting = h.manager.start(h.instance)
    await entered.promise
    await expect(h.manager.preparePluginUpdate(h.instance.id, true)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    finished.resolve()
    await starting
    expect(h.spawn).not.toHaveBeenCalled()
    const release = await h.manager.preparePluginUpdate(h.instance.id, false)
    release()
  })

  it('运行时升级已在进行时拒绝租约，不插入插件更新', async () => {
    const latest = deferred<string>()
    const resolving = vi.fn(() => latest.promise)
    const h = harness({
      installer: makeFakeInstaller({ resolveLatestVersion: resolving })
    })
    const upgrading = h.manager.upgradeInstance(h.instance)
    await vi.waitFor(() => expect(resolving).toHaveBeenCalledOnce())
    await expect(h.manager.preparePluginUpdate(h.instance.id, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    latest.resolve('0.1.5-rc.1')
    await upgrading
    const release = await h.manager.preparePluginUpdate(h.instance.id, false)
    release()
  })

  it.skipIf(process.platform === 'win32')('意外退出失去运行条目后仍核对保留的进程树', async () => {
    const h = harness()
    await h.boot()
    h.children[0]?.emit('exit', 1, null)
    await waitForStatus(h.manager, h.instance.id, 'error')
    processState.drain.mockResolvedValue(false)
    await expect(h.manager.preparePluginUpdate(h.instance.id, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    processState.drain.mockResolvedValue(true)
    const release = await h.manager.preparePluginUpdate(h.instance.id, false)
    release()
  })

  it('停止阶段通知抛错会释放租约，不静默执行停止', async () => {
    const h = harness()
    await h.boot()
    await expect(
      h.manager.preparePluginUpdate(h.instance.id, true, () => {
        throw new Error('cancelled')
      })
    ).rejects.toThrow('cancelled')
    expect(h.children[0]?.killCall).toEqual([])
    await h.manager.start(h.instance)
    expect(h.spawn).toHaveBeenCalledOnce()
  })

  it('Windows运行中通过可await taskkill成功和exit证据获得租约', async () => {
    const h = harness()
    await h.boot()
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const release = await h.manager.preparePluginUpdate(h.instance.id, true)
    expect(processState.killTree).toHaveBeenCalledWith(h.children[0], 2)
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('stopped')
    release()
    const releaseNext = await h.manager.preparePluginUpdate(h.instance.id, false)
    releaseNext()
  })

  it('Windows严格taskkill失败时拒绝并释放租约，不能只杀父进程后假报成功', async () => {
    const h = harness()
    await h.boot()
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    processState.killTree.mockResolvedValue(false)
    await expect(h.manager.preparePluginUpdate(h.instance.id, true)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('running')
    await h.manager.start(h.instance)
    expect(h.spawn).toHaveBeenCalledOnce()
  })

  it('Windows父进程已经退出但子树未知时拒绝，不对可能复用的PID发taskkill', async () => {
    const h = harness()
    await h.boot()
    h.children[0]?.emit('exit', 1, null)
    await waitForStatus(h.manager, h.instance.id, 'error')
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    await expect(h.manager.preparePluginUpdate(h.instance.id, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(processState.killTree).not.toHaveBeenCalled()
  })

  it('停止阶段异步回执完成前不发送停止信号', async () => {
    const h = harness()
    await h.boot()
    const receipt = deferred<void>()
    const preparing = h.manager.preparePluginUpdate(h.instance.id, true, () => receipt.promise)
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.children[0]?.killCall).toEqual([])
    receipt.resolve()
    const release = await preparing
    release()
  })

  it.skipIf(process.platform === 'win32')(
    '租约取消已排队的自动重启，更新期间不重新spawn',
    async () => {
      let record = localInstance()
      const h = harness({
        store: { get: async () => record, update: async () => record },
        restartPolicy: { baseMs: 100, maxMs: 100 }
      })
      record = { ...h.instance, autoRestart: true }
      await h.boot()
      vi.useFakeTimers()
      const failed = deferred<void>()
      const unsubscribe = h.manager.onStatus((event) => {
        if (event.id === h.instance.id && event.status === 'error') failed.resolve()
      })
      h.children[0]?.emit('exit', 1, null)
      await failed.promise
      const release = await h.manager.preparePluginUpdate(h.instance.id, true)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(h.spawn).toHaveBeenCalledOnce()
      expect(h.manager.statusOf(h.instance.id)?.status).toBe('stopped')
      unsubscribe()
      release()
    }
  )

  it('停止阶段异步回执失败释放租约，不发送停止信号', async () => {
    const h = harness()
    await h.boot()
    await expect(
      h.manager.preparePluginUpdate(h.instance.id, true, async () => {
        throw new Error('receipt failed')
      })
    ).rejects.toThrow('receipt failed')
    expect(h.children[0]?.killCall).toEqual([])
    await h.manager.start(h.instance)
    expect(h.spawn).toHaveBeenCalledOnce()
  })
})

describe('canonical profile 运行时租约', () => {
  it('租约后新建同profile的ID不能start/adopt/upgrade，释放后恢复', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    const peer = localInstance({ useDefaultSpace: true })
    h.records.set(peer.id, peer)
    await expect(h.manager.start(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(h.manager.upgradeInstance(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.spawn).not.toHaveBeenCalled()
    release()
    await h.boot(peer)
    await h.manager.stop(peer.id)
    await h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
    await h.manager.stop(peer.id)
    await expect(h.manager.upgradeInstance(peer)).resolves.toBeUndefined()
  })

  it('传入旧record时按store最新membership阻止编辑进锁定profile的ID', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true, profile: 'other' })
    h.records.set(peer.id, peer)
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    const edited = { ...peer, profile: null }
    h.records.set(peer.id, edited)
    await expect(h.manager.start(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(h.manager.upgradeInstance(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    release()
    await h.boot(edited)
    await h.manager.stop(peer.id)
    await h.manager.adopt(edited, { pid: 123, port: 3080, patch: null })
  })

  it('不同profile保持可用，但另一个operation不能误加入同profile租约', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true })
    const other = localInstance({ useDefaultSpace: true, profile: 'other' })
    h.records.set(peer.id, peer)
    h.records.set(other.id, other)
    const first = await h.manager.prepareProfileUpdate(h.instance, false)
    await expect(h.manager.prepareProfileUpdate(peer, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    const independent = await h.manager.prepareProfileUpdate(other, false)
    independent()
    first()
    const next = await h.manager.prepareProfileUpdate(peer, false)
    first()
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    next()
  })

  it('已存在的共享profile运行实例不借target停止确认一起终止', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true })
    h.records.set(peer.id, peer)
    await h.boot(peer)
    await expect(h.manager.prepareProfileUpdate(h.instance, true)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    expect(h.manager.statusOf(peer.id)?.status).toBe('running')
    await h.manager.stop(peer.id)
    if (process.platform === 'win32') {
      // Windows 只能靠活着的 PID 做 taskkill 追溯；实例停掉之后子树无法证明已排空，
      // 所以这里继续保守拒绝，而不是把「父进程已退出」当成整棵树已停。
      await expect(h.manager.prepareProfileUpdate(h.instance, false)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      return
    }
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    release()
  })

  it('运行中的实际profile identity保留，record编辑离开不能隐藏共享消费者', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true })
    h.records.set(peer.id, peer)
    await h.boot(peer)
    h.records.set(peer.id, { ...peer, profile: 'other' })
    await expect(h.manager.prepareProfileUpdate(h.instance, true)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    await h.manager.stop(peer.id)
  })

  it('外部接管的实际profile identity也保留，编辑离开后仍拒绝更新', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true })
    h.records.set(peer.id, peer)
    await h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
    h.records.set(peer.id, { ...peer, profile: 'other' })
    await expect(h.manager.prepareProfileUpdate(h.instance, true)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.manager.statusOf(peer.id)?.status).toBe('running')
  })

  it('符号链接home别名的不同ID按canonical path归为同profile', async () => {
    const h = harness()
    const peer = localInstance()
    h.records.set(peer.id, peer)
    const targetHome = join(dataRoot, 'homes', h.instance.id)
    await mkdir(targetHome, { recursive: true })
    await symlink(targetHome, join(dataRoot, 'homes', peer.id), 'junction')
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    await expect(h.manager.start(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    release()
  })

  it('最后环境await期间编辑membership，最终硬hook阻止旧record迟到spawn', async () => {
    const entered = deferred<void>()
    const environment = deferred<Map<string, string> | null>()
    const h = harness(
      {
        shellEnv: async () => {
          entered.resolve()
          return environment.promise
        }
      },
      { useDefaultSpace: true }
    )
    const peer = localInstance({ useDefaultSpace: true, profile: 'other' })
    h.records.set(peer.id, peer)
    const starting = h.manager.start(peer)
    await entered.promise
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    h.records.set(peer.id, { ...peer, profile: null })
    environment.resolve(null)
    await starting
    expect(h.spawn).not.toHaveBeenCalled()
    expect(h.manager.statusOf(peer.id)?.status).toBe('error')
    release()
    await h.boot({ ...peer, profile: null })
  })

  it('持久quarantine阻止新runtime实例start/adopt/upgrade而非只保护内存lease', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const profile = canonicalProfilePath(join(dataRoot, '.dsh', 'profiles', 'web'))
    processState.quarantine.mockImplementation((candidate) => candidate === profile)
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(h.manager.upgradeInstance(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.spawn).not.toHaveBeenCalled()
    processState.quarantine.mockReturnValue(false)
    await h.boot()
  })

  it('quarantine在最终await期间出现时硬阻止spawn，不被soft beforeSpawn吞掉', async () => {
    const entered = deferred<void>()
    const environment = deferred<Map<string, string> | null>()
    const h = harness({
      shellEnv: async () => {
        entered.resolve()
        return environment.promise
      }
    })
    const starting = h.manager.start(h.instance)
    await entered.promise
    processState.quarantine.mockReturnValue(true)
    environment.resolve(null)
    await starting
    expect(h.spawn).not.toHaveBeenCalled()
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('error')
  })

  it('请求源配置在阶段回执期间改变时拒绝返回profile租约', async () => {
    const h = harness()
    await h.boot()
    const work = vi.fn()
    await expect(
      h.manager
        .prepareProfileUpdate(h.instance, true, async () => {
          h.records.set(h.instance.id, { ...h.instance, dshVersion: '8.8.8' })
        })
        .then(work)
    ).rejects.toMatchObject({ code: 'invalid-state' })
    expect(work).not.toHaveBeenCalled()
    h.records.set(h.instance.id, h.instance)
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    release()
  })

  it('自定义launcher的实际profile无法证明时保守拒绝自动更新', async () => {
    const h = harness({}, { launcher: 'dush' })
    await expect(h.manager.prepareProfileUpdate(h.instance, false)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it('Hub回写的runCommand只是展示串，不能据此拒绝标准托管实例更新', async () => {
    const h = harness({}, { runCommand: 'dsh --profile web --port 3080 --no-open' })
    const release = await h.manager.prepareProfileUpdate(h.instance, false)
    expect(h.spawn).not.toHaveBeenCalled()
    release()
  })
})
