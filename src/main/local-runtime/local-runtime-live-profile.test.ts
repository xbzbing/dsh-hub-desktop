import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalInstance } from '@shared/contracts'
import {
  createLocalRuntime,
  type LocalRuntimeManager,
  type LocalRuntimeOptions
} from './local-runtime'
import { localInstance, makeFakeChild, makeFakeInstaller, readyLine } from './local-runtime.testkit'
import type { FakeChild } from './local-runtime.testkit'
import { canonicalProfilePath } from './profile-path'
import { pluginMessage } from './plugin-messages'
import type { Entry } from './entry'
import type { SpawnLike, SpawnedProcess } from '../transport/spawn'

const processState = vi.hoisted(() => ({
  waitExit: vi.fn(async () => true),
  drain: vi.fn(async () => true),
  killTree: vi.fn(async () => true),
  quarantine: vi.fn<(profile: string) => boolean>(() => false),
  entries: null as Map<string, Entry> | null
}))

vi.mock('./launch', async (importActual) => {
  const actual = await importActual<typeof import('./launch')>()
  return {
    ...actual,
    createLauncher: (deps: import('./launch').LauncherDeps) => {
      processState.entries = deps.entries
      return actual.createLauncher(deps)
    }
  }
})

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

let dataRoot: string
const managers: LocalRuntimeManager[] = []

beforeEach(async () => {
  vi.clearAllMocks()
  processState.waitExit.mockResolvedValue(true)
  processState.drain.mockResolvedValue(true)
  processState.quarantine.mockReturnValue(false)
  dataRoot = await mkdtemp(join(tmpdir(), 'hub-live-profile-'))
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
  const spawn = vi.fn<SpawnLike>(() => {
    const child = makeFakeChild({ pid: 999_700 - children.length })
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
  const entries = processState.entries!
  const boot = async (record = instance) => {
    const count = children.length + 1
    const starting = manager.start(record)
    await vi.waitFor(() => expect(children.length).toBe(count))
    children.at(-1)?.stdout.write(readyLine())
    await starting
    expect(manager.statusOf(record.id)?.status).toBe('running')
  }
  return { instance, records, manager, children, spawn, installer, boot, entries }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('non-stopping plugin profile lease', () => {
  it('binds a ready managed process to its actual profile, URL, port and version without stopping', async () => {
    const h = harness()
    await h.boot()
    const stop = vi.spyOn(h.manager, 'stop')
    const lease = await h.manager.acquirePluginProfile(h.instance)
    expect(lease).toMatchObject({
      mode: 'live',
      profileDir: canonicalProfilePath(join(dataRoot, 'homes', h.instance.id, 'profiles', 'web')),
      accessUrl: 'http://127.0.0.1:31234/?token=test-token',
      port: 31234,
      version: '9.9.9'
    })
    await expect(lease.assertCurrent()).resolves.toBeUndefined()
    expect(stop).not.toHaveBeenCalled()
    expect(h.children[0]?.killCall).toEqual([])
    expect(processState.killTree).not.toHaveBeenCalled()
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('running')
    lease.release()
  })

  it('acquires an offline profile without calling stop and blocks start/adopt/upgrade until release', async () => {
    const h = harness()
    const stop = vi.spyOn(h.manager, 'stop')
    const lease = await h.manager.acquirePluginProfile(h.instance)
    expect(lease.mode).toBe('offline')
    await expect(lease.assertCurrent()).resolves.toBeUndefined()
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(h.manager.upgradeInstance(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(stop).not.toHaveBeenCalled()
    expect(h.spawn).not.toHaveBeenCalled()
    lease.release()
    await h.boot()
  })

  it.each(['offline', 'live'] as const)(
    'keeps %s release idempotent without unlocking a newer lease',
    async (mode) => {
      const h = harness()
      if (mode === 'live') await h.boot()
      const lease = await h.manager.acquirePluginProfile(h.instance)
      lease.release()
      await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
      const next = await h.manager.acquirePluginProfile(h.instance)
      lease.release()
      await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
      await expect(
        h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
      ).rejects.toMatchObject({ code: 'invalid-state' })
      await expect(h.manager.upgradeInstance(h.instance)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      await expect(next.assertCurrent()).resolves.toBeUndefined()
      expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
      next.release()
    }
  )

  it('rejects adopted external processes without disconnecting them or killing', async () => {
    const h = harness()
    await h.manager.adopt(h.instance, { pid: 123, port: 3080, patch: null })
    const stop = vi.spyOn(h.manager, 'stop')
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.manager.urlOf(h.instance.id)).toBe('http://127.0.0.1:3080')
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('running')
    expect(stop).not.toHaveBeenCalled()
    expect(processState.killTree).not.toHaveBeenCalled()
  })

  it.each(['offline', 'live'] as const)(
    'accepts an explicit dsh launcher for a %s profile',
    async (mode) => {
      const h = harness({}, { launcher: 'dsh' })
      if (mode === 'live') await h.boot()
      const lease = await h.manager.acquirePluginProfile(h.instance)
      expect(lease.mode).toBe(mode)
      await expect(lease.assertCurrent()).resolves.toBeUndefined()
      expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
      lease.release()
    }
  )

  it.each([
    { launcher: 'dush', useDefaultSpace: false },
    { launcher: 'duush', useDefaultSpace: false },
    { launcher: 'dush', useDefaultSpace: true },
    { launcher: 'duush', useDefaultSpace: true }
  ] as const)(
    'binds a ready wrapper to the dsh and profile injected at spawn: %j',
    async (record) => {
      const h = harness({}, record)
      await h.boot()
      const invocation = h.spawn.mock.calls[0]![0]
      expect(invocation.env.DSH_BIN).toBe('/fake/dsh')
      expect(invocation.env.DSH_HOME).toBe(invocation.cwd)
      expect(invocation.args).toContain('--profile')
      const lease = await h.manager.acquirePluginProfile(h.instance)
      expect(lease).toMatchObject({ mode: 'live', version: '9.9.9', port: 31234 })
      await expect(lease.assertCurrent()).resolves.toBeUndefined()
      expect(h.children[0]?.killCall).toEqual([])
      lease.release()
    }
  )

  it.each(['dush', 'duush'] as const)(
    'rejects a ready %s wrapper without a resolved dsh entry even with a recorded version',
    async (launcher) => {
      const h = harness(
        { pathProbe: { probe: async () => null } },
        { launcher, useDefaultSpace: true, dshVersion: '9.9.9' }
      )
      await h.boot()
      expect(h.spawn.mock.calls[0]![0].env.DSH_BIN).toBeUndefined()
      await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
        code: 'invalid-state',
        message: expect.stringContaining('启动入口与 Hub 记录的运行证据不一致')
      })
      expect(h.children[0]?.killCall).toEqual([])
    }
  )

  it.each(['dush', 'duush'] as const)(
    'acquires an offline lease for a stopped shared %s instance after its process tree drains',
    async (launcher) => {
      const killTreeAndWait = vi.fn(async (child: SpawnedProcess) => {
        child.kill('SIGTERM')
        return true
      })
      const h = harness({ killTreeAndWait }, { launcher, useDefaultSpace: true })
      await h.boot()
      await h.manager.stop(h.instance.id)
      expect(h.manager.statusOf(h.instance.id)?.status).toBe('stopped')

      const lease = await h.manager.acquirePluginProfile(h.instance)
      expect(lease).toMatchObject({
        mode: 'offline',
        profileDir: canonicalProfilePath(join(dataRoot, '.dsh', 'profiles', 'web'))
      })
      await expect(lease.assertCurrent()).resolves.toBeUndefined()
      await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
      expect(h.spawn).toHaveBeenCalledOnce()

      h.records.set(h.instance.id, { ...h.instance, launcher: 'dsh' })
      await expect(lease.assertCurrent()).rejects.toMatchObject({
        code: 'invalid-state',
        message: expect.stringContaining(pluginMessage('main.plugin.lease.reason.record'))
      })
      lease.release()
    }
  )

  it('rejects a wrapper whose dsh entry was only a relative command', async () => {
    const h = harness(
      { pathProbe: { probe: async () => ({ command: 'dsh', version: '9.9.9' }) } },
      { launcher: 'duush', useDefaultSpace: true }
    )
    await h.boot()
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
  })

  it.each([null, 'dsh', 'duush'] as const)(
    'rejects a ready wrapper when its record launcher is replaced with %s before acquisition',
    async (launcher) => {
      const h = harness({}, { launcher: 'dush' })
      await h.boot()
      const edited = { ...h.instance, launcher }
      h.records.set(h.instance.id, edited)
      await expect(h.manager.acquirePluginProfile(edited)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      expect(h.children[0]?.killCall).toEqual([])
    }
  )

  it.each([
    { command: null, launcher: null },
    { command: null, launcher: 'dsh' },
    { command: 'dsh', launcher: null },
    { command: 'dsh', launcher: 'dsh' }
  ] as const)(
    'does not turn an unproven wrapper into a default runtime by editing its record: %j',
    async (edit) => {
      const h = harness(
        {
          pathProbe: {
            probe: async () =>
              edit.command === null ? null : { command: edit.command, version: '9.9.9' }
          }
        },
        { launcher: 'duush', useDefaultSpace: true, dshVersion: '9.9.9' }
      )
      await h.boot()
      const edited = { ...h.instance, launcher: edit.launcher }
      h.records.set(h.instance.id, edited)
      await expect(h.manager.acquirePluginProfile(edited)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      expect(h.children[0]?.killCall).toEqual([])
    }
  )

  it('rejects starting processes without cancelling or stopping them', async () => {
    const h = harness()
    const starting = h.manager.start(h.instance)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    h.children[0]!.stdout.write(readyLine())
    await starting
    const lease = await h.manager.acquirePluginProfile(h.instance)
    expect(lease.mode).toBe('live')
    lease.release()
  })

  it('rejects stopping processes rather than waiting for their stop to finish', async () => {
    const h = harness()
    await h.boot()
    const exit = deferred<boolean>()
    processState.waitExit.mockImplementationOnce(() => exit.promise)
    h.children[0]!.kill = vi.fn(() => true)
    const stopping = h.manager.stop(h.instance.id)
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]!.kill).toHaveBeenCalledTimes(1)
    exit.resolve(true)
    await stopping
  })

  it('rejects an existing quarantine but permits its own new running marker after acquisition', async () => {
    const h = harness()
    processState.quarantine.mockReturnValue(true)
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    processState.quarantine.mockReturnValue(false)
    await h.boot()
    const lease = await h.manager.acquirePluginProfile(h.instance)
    processState.quarantine.mockReturnValue(true)
    await expect(lease.assertCurrent()).resolves.toBeUndefined()
    expect(h.children[0]?.killCall).toEqual([])
    lease.release()
  })

  it.each([
    { profile: 'other' },
    { dshVersion: '10.0.0' },
    { launcher: 'dush' },
    { useDefaultSpace: true }
  ] satisfies Partial<LocalInstance>[])(
    'rechecks current record identity after live acquisition: %j',
    async (edit) => {
      const h = harness()
      await h.boot()
      const lease = await h.manager.acquirePluginProfile(h.instance)
      h.records.set(h.instance.id, { ...h.instance, ...edit })
      await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
      expect(h.children[0]?.killCall).toEqual([])
      lease.release()
    }
  )

  it('rejects deleted records instead of falling back to a stale instance snapshot', async () => {
    const h = harness()
    const lease = await h.manager.acquirePluginProfile(h.instance)
    h.records.delete(h.instance.id)
    await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
    lease.release()
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
  })

  it('does not let mutating the input record silently change the lease snapshot', async () => {
    const h = harness()
    const lease = await h.manager.acquirePluginProfile(h.instance)
    h.instance.profile = 'other'
    await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
    lease.release()
  })

  it('rejects current profiles that differ from the profile actually passed to spawn', async () => {
    const h = harness()
    await h.boot()
    const edited = { ...h.instance, profile: 'other' }
    h.records.set(h.instance.id, edited)
    await expect(h.manager.acquirePluginProfile(edited)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'detects a symlink profile retargeted after acquisition',
    async () => {
      const h = harness()
      const profile = join(dataRoot, 'homes', h.instance.id, 'profiles', 'web')
      const first = join(dataRoot, 'first-profile')
      const second = join(dataRoot, 'second-profile')
      await Promise.all([mkdir(dirname(profile), { recursive: true }), mkdir(first), mkdir(second)])
      await symlink(first, profile)
      await h.boot()
      const lease = await h.manager.acquirePluginProfile(h.instance)
      expect(lease.profileDir).toBe(canonicalProfilePath(first))
      expect(resolve(profile)).toBe(
        join(resolve(dataRoot), 'homes', h.instance.id, 'profiles', 'web')
      )
      await rm(profile)
      await symlink(second, profile)
      await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
      expect(h.children[0]?.killCall).toEqual([])
      lease.release()
    }
  )

  it('rejects a replaced Entry even if its child, URL, port and version are identical', async () => {
    const h = harness()
    await h.boot()
    const lease = await h.manager.acquirePluginProfile(h.instance)
    h.entries.set(h.instance.id, { ...h.entries.get(h.instance.id)! })
    await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.children[0]?.killCall).toEqual([])
    lease.release()
  })

  it.each([
    { url: 'http://127.0.0.1:31234/?token=replaced' },
    { port: 31235 },
    { version: '10.0.0' },
    { ready: false },
    { stopping: true },
    { child: null }
  ] satisfies Partial<Entry>[])(
    'invalidates a live lease when the running Entry changes: %j',
    async (edit) => {
      const h = harness()
      await h.boot()
      const lease = await h.manager.acquirePluginProfile(h.instance)
      const entry = h.entries.get(h.instance.id)!
      const original = { ...entry }
      Object.assign(entry, edit)
      await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
      Object.assign(entry, original)
      expect(h.children[0]?.killCall).toEqual([])
      lease.release()
    }
  )

  it('invalidates a live lease when its child exits, retaining the unknown old tree', async () => {
    const h = harness()
    await h.boot()
    const lease = await h.manager.acquirePluginProfile(h.instance)
    h.children[0]!.emit('exit', 1, null)
    await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
    lease.release()
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    expect(processState.drain).not.toHaveBeenCalled()
  })

  it('does not mistake an earlier unconfirmed child for the current live child', async () => {
    const h = harness()
    await h.boot()
    h.children[0]!.emit('exit', 1, null)
    await h.boot()
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state',
      message: expect.stringContaining('本次启动的子进程已退出或无法确认')
    })
    expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
    expect(h.manager.statusOf(h.instance.id)?.status).toBe('running')
    expect(processState.drain).not.toHaveBeenCalled()
  })

  it('clears the old Windows tree after a confirmed tree stop and allows a later live lease', async () => {
    const killTreeAndWait = vi.fn(async (child: SpawnedProcess) => {
      child.kill('SIGTERM')
      return true
    })
    const h = harness({ killTreeAndWait })
    await h.boot()
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    await h.manager.stop(h.instance.id)
    expect(killTreeAndWait).toHaveBeenCalledWith(h.children[0], 1)
    await h.boot()
    const lease = await h.manager.acquirePluginProfile(h.instance)
    expect(lease.mode).toBe('live')
    lease.release()
  })

  it('keeps an unconfirmed Windows tree blocking a later live lease', async () => {
    const killTreeAndWait = vi.fn(async () => false)
    const h = harness({ killTreeAndWait }, { launcher: 'duush' })
    await h.boot()
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    await h.manager.stop(h.instance.id)
    expect(killTreeAndWait).toHaveBeenCalledWith(h.children[0], 1)
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state',
      message: expect.stringContaining(pluginMessage('main.plugin.lease.reason.child'))
    })
    await h.boot()
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual(['SIGTERM'])
  })

  it.each(['offline', 'live'] as const)(
    'rejects another active member of a shared %s profile without stopping either member',
    async (mode) => {
      const h = harness({}, { useDefaultSpace: true })
      const peer = localInstance({ useDefaultSpace: true })
      h.records.set(peer.id, peer)
      if (mode === 'live') await h.boot()
      await h.boot(peer)
      const stop = vi.spyOn(h.manager, 'stop')
      await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      expect(stop).not.toHaveBeenCalled()
      expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
      expect(h.manager.statusOf(peer.id)?.status).toBe('running')
    }
  )

  it('uses actual shared profile occupancy even when the peer record was edited to another profile', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true })
    h.records.set(peer.id, peer)
    await h.boot(peer)
    h.records.set(peer.id, { ...peer, profile: 'other' })
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
  })

  it.each(['external', 'custom'] as const)(
    'rejects same-profile %s conflict evidence without treating it as a trusted live identity',
    async (source) => {
      const h = harness({}, { useDefaultSpace: true })
      const peer = localInstance({
        useDefaultSpace: true,
        launcher: source === 'custom' ? 'dush' : null
      })
      h.records.set(peer.id, peer)
      if (source === 'external') await h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
      else await h.boot(peer)
      await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      expect(h.manager.statusOf(peer.id)?.status).toBe('running')
      expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
    }
  )

  it.each(['external', 'custom'] as const)(
    'does not globally block a different isolated profile because another %s instance is running',
    async (source) => {
      const h = harness()
      const peer = localInstance({ launcher: source === 'custom' ? 'dush' : null })
      h.records.set(peer.id, peer)
      if (source === 'external') await h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
      else await h.boot(peer)
      const lease = await h.manager.acquirePluginProfile(h.instance)
      expect(lease.mode).toBe('offline')
      await expect(lease.assertCurrent()).resolves.toBeUndefined()
      expect(h.manager.statusOf(peer.id)?.status).toBe('running')
      expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
      lease.release()
    }
  )

  it('rejects a queued target start instead of cancelling the startup preparation', async () => {
    const entered = deferred<void>()
    const ready = deferred<void>()
    const h = harness({
      beforeSpawn: async () => {
        entered.resolve()
        await ready.promise
      }
    })
    const starting = h.manager.start(h.instance)
    await entered.promise
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.spawn).not.toHaveBeenCalled()
    ready.resolve()
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.children[0]!.stdout.write(readyLine())
    await starting
    const lease = await h.manager.acquirePluginProfile(h.instance)
    expect(lease.mode).toBe('live')
    lease.release()
  })

  it('rejects a queued shared-profile peer instead of letting it borrow the target live identity', async () => {
    const entered = deferred<void>()
    const ready = deferred<void>()
    const peer = localInstance({ useDefaultSpace: true })
    const h = harness(
      {
        beforeSpawn: async (record) => {
          if (record.id === peer.id) {
            entered.resolve()
            await ready.promise
          }
        }
      },
      { useDefaultSpace: true }
    )
    h.records.set(peer.id, peer)
    await h.boot()
    const starting = h.manager.start(peer)
    await entered.promise
    h.records.set(peer.id, { ...peer, profile: 'other' })
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.children[0]?.killCall).toEqual([])
    ready.resolve()
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.children[1]!.stdout.write(readyLine())
    await starting
  })

  it.each(['target', 'peer'] as const)(
    'rejects an in-flight runtime upgrade of a shared-profile %s',
    async (member) => {
      const latest = deferred<string>()
      const resolving = vi.fn(() => latest.promise)
      const h = harness(
        {
          installer: makeFakeInstaller({
            resolveLatestVersion: resolving,
            listInstalled: async () => [
              {
                version: '0.1.5-rc.1',
                dir: '/tmp/runtimes/dsh-0.1.5-rc.1',
                entry: '/tmp/runtimes/dsh-0.1.5-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js',
                installedAt: '2026-09-15T00:00:00.000Z'
              }
            ]
          })
        },
        { useDefaultSpace: true, dshVersion: '0.1.5-rc.1' }
      )
      const peer = localInstance({ useDefaultSpace: true, dshVersion: '0.1.5-rc.1' })
      h.records.set(peer.id, peer)
      const upgrading = h.manager.upgradeInstance(member === 'target' ? h.instance : peer)
      await vi.waitFor(() => expect(resolving).toHaveBeenCalledOnce())
      const stop = vi.spyOn(h.manager, 'stop')
      await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
        code: 'invalid-state'
      })
      expect(stop).not.toHaveBeenCalled()
      latest.resolve('0.1.5-rc.1')
      await upgrading
      const lease = await h.manager.acquirePluginProfile(h.instance)
      expect(lease.mode).toBe('offline')
      lease.release()
    }
  )

  it('rejects a shared-profile automatic restart instead of cancelling its timer', async () => {
    const h = harness(
      { restartPolicy: { baseMs: 10_000, maxMs: 10_000 } },
      { autoRestart: true, useDefaultSpace: true }
    )
    const peer = localInstance({ useDefaultSpace: true, autoRestart: true })
    h.records.set(peer.id, peer)
    await h.boot(peer)
    vi.useFakeTimers()
    const failed = deferred<void>()
    const unsubscribe = h.manager.onStatus((event) => {
      if (event.id === peer.id && event.status === 'error') failed.resolve()
    })
    h.children[0]!.emit('exit', 1, null)
    await failed.promise
    await expect(h.manager.acquirePluginProfile(h.instance)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(h.manager.statusOf(peer.id)?.detail).toContain('后自动重启')
    expect(h.children[0]?.killCall).toEqual([])
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    unsubscribe()
  })

  it.each(['offline', 'live'] as const)(
    'blocks new shared-profile IDs during a %s lease and allows independent profiles',
    async (mode) => {
      const h = harness({}, { useDefaultSpace: true })
      if (mode === 'live') await h.boot()
      const lease = await h.manager.acquirePluginProfile(h.instance)
      const peer = localInstance({ useDefaultSpace: true })
      const other = localInstance({ useDefaultSpace: true, profile: 'other' })
      h.records.set(peer.id, peer)
      h.records.set(other.id, other)
      await expect(h.manager.start(peer)).rejects.toMatchObject({ code: 'invalid-state' })
      await expect(
        h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
      ).rejects.toMatchObject({ code: 'invalid-state' })
      await expect(h.manager.upgradeInstance(peer)).rejects.toMatchObject({ code: 'invalid-state' })
      const independent = await h.manager.acquirePluginProfile(other)
      expect(independent.mode).toBe('offline')
      independent.release()
      await h.boot(other)
      await expect(lease.assertCurrent()).resolves.toBeUndefined()
      expect(h.children.every((child) => child.killCall.length === 0)).toBe(true)
      lease.release()
      await h.boot(peer)
    }
  )

  it('checks latest record membership before start/adopt/upgrade with a stale snapshot', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true, profile: 'other' })
    h.records.set(peer.id, peer)
    const lease = await h.manager.acquirePluginProfile(h.instance)
    h.records.set(peer.id, { ...peer, profile: null })
    await expect(h.manager.start(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(
      h.manager.adopt(peer, { pid: 123, port: 3080, patch: null })
    ).rejects.toMatchObject({ code: 'invalid-state' })
    await expect(h.manager.upgradeInstance(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.spawn).not.toHaveBeenCalled()
    lease.release()
  })

  it('invalidates an acquired lease if another active instance is edited into its profile', async () => {
    const h = harness({}, { useDefaultSpace: true })
    const peer = localInstance({ useDefaultSpace: true, profile: 'other' })
    h.records.set(peer.id, peer)
    await h.boot(peer)
    const lease = await h.manager.acquirePluginProfile(h.instance)
    h.records.set(peer.id, { ...peer, profile: null })
    await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.children[0]?.killCall).toEqual([])
    lease.release()
  })

  it('keeps the profile reserved while the initial record lookup is pending', async () => {
    const record = localInstance({ useDefaultSpace: true })
    const lookup = deferred<LocalInstance>()
    const h = harness({ store: { get: () => lookup.promise, update: async () => record } }, record)
    const acquiring = h.manager.acquirePluginProfile(h.instance)
    await expect(h.manager.start(h.instance)).rejects.toMatchObject({ code: 'invalid-state' })
    const peer = localInstance({ useDefaultSpace: true })
    await expect(h.manager.start(peer)).rejects.toMatchObject({ code: 'invalid-state' })
    expect(h.spawn).not.toHaveBeenCalled()
    lookup.resolve(record)
    const lease = await acquiring
    expect(lease.mode).toBe('offline')
    lease.release()
  })
})
