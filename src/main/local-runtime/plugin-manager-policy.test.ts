import { describe, expect, it, vi } from 'vitest'
import { ManagedPluginCommandError } from './plugin-managed-command'
import { createPluginManager } from './plugin-manager'
import {
  FREE_SEARCH_MANIFEST,
  baseOptions,
  fakeBundles,
  fakeRun,
  localInstance,
  memoryStore,
  stateWith
} from './plugin-manager.testkit'

const NAME = '@xbzbing/dsh-git-panel'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('plugin manager policy mutation boundaries', () => {
  it('卸载锁定插件清除旧锁，允许重新安装并锁定或解锁新版本', async () => {
    const run = fakeRun()
    const stateStore = memoryStore()
    const manager = createPluginManager({ ...baseOptions(run), stateStore })
    const instance = localInstance({ id: 'remove-version-lock' })
    await manager.setVersionLocked(instance, NAME, true)
    expect((await stateStore.read(instance.id)).versionLocks[NAME]?.version).toBe('1.1.0')

    await manager.remove(instance, NAME)
    expect((await stateStore.read(instance.id)).versionLocks[NAME]).toBeUndefined()
    expect((await manager.list(instance)).some((item) => item.name === NAME)).toBe(false)
    await expect(manager.install(instance, `${NAME}@1.2.0`)).resolves.toMatchObject({
      application: 'restart-required'
    })
    await expect(manager.setVersionLocked(instance, NAME, true)).resolves.toMatchObject({
      version: '1.2.0'
    })
    await expect(manager.setVersionLocked(instance, NAME, false)).resolves.toBeNull()
    expect((await stateStore.read(instance.id)).versionLocks[NAME]).toBeUndefined()
    expect((await manager.list(instance)).find((item) => item.name === NAME)?.version).toBe('1.2.0')
  })

  it('已不在 profile 的插件仍可清除残留锁，不要求重新安装才能解锁', async () => {
    const run = fakeRun(undefined, '[]')
    const stateStore = memoryStore()
    const instance = localInstance({ id: 'unlock-missing-plugin' })
    await stateStore.write(
      instance.id,
      stateWith({
        versionLocks: { [NAME]: { version: '1.1.0', lockedAt: '2026-01-01T00:00:00.000Z' } }
      })
    )
    const manager = createPluginManager({ ...baseOptions(run), stateStore })
    await expect(manager.setVersionLocked(instance, NAME, false)).resolves.toBeNull()
    expect((await stateStore.read(instance.id)).versionLocks).toEqual({})
    expect(run.mock.calls.some(([, args]) => args.includes('view') || args.includes('add'))).toBe(
      false
    )
  })

  it('升级准备期间卸载必须拒绝，不得绕过同 profile 的写互斥', async () => {
    const run = fakeRun()
    const entered = deferred()
    const settle = deferred()
    const manager = createPluginManager({
      ...baseOptions(run),
      artifactPreparer: {
        prepare: async () => {
          entered.resolve()
          await settle.promise
          return {
            path: '/test-artifacts/policy.tgz',
            integrity: 'sha512-test-artifact',
            dispose: async () => undefined
          }
        }
      }
    })
    const instance = localInstance({ id: 'remove-upgrade-mutex' })
    const update = manager.upgrade(instance, NAME, '1.2.0')
    const outcome = update.then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error })
    )
    await entered.promise
    try {
      await expect(manager.remove(instance, NAME)).rejects.toThrow(/正在进行插件操作|profile.*操作/)
      expect(run.mock.calls.some(([, args]) => args.includes('remove'))).toBe(false)
      expect((await manager.list(instance)).find((item) => item.name === NAME)?.version).toBe(
        '1.1.0'
      )
    } finally {
      settle.resolve()
      await outcome
    }
    expect((await outcome).error).toBeNull()
    expect((await manager.list(instance)).find((item) => item.name === NAME)?.version).toBe('1.2.0')
  })

  it('锁定的列表读取悬置后升级启动，锁提交不能穿越 profile 写操作', async () => {
    const run = fakeRun()
    const original = run.getMockImplementation()
    if (!original) throw new Error('必须提供状态化命令 fixture')
    const readEntered = deferred()
    const finishRead = deferred()
    const updateEntered = deferred()
    const finishUpdate = deferred()
    let pauseRead = true
    run.mockImplementation(async (...args) => {
      const result = await original(...args)
      if (args[1].includes('list') && pauseRead) {
        pauseRead = false
        readEntered.resolve()
        await finishRead.promise
      }
      return result
    })
    const stateStore = memoryStore()
    const manager = createPluginManager({
      ...baseOptions(run),
      stateStore,
      artifactPreparer: {
        prepare: async () => {
          updateEntered.resolve()
          await finishUpdate.promise
          return {
            path: '/test-artifacts/lock-race.tgz',
            integrity: 'sha512-test-artifact',
            dispose: async () => undefined
          }
        }
      }
    })
    const instance = localInstance({ id: 'policy-list-race' })
    const lock = manager.setVersionLocked(instance, NAME, true)
    const lockOutcome = lock.then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error })
    )
    await readEntered.promise
    const update = manager.upgrade(instance, NAME, '1.2.0')
    const updateOutcome = update.then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error })
    )
    // 允许在列表读取前就预留 profile 的安全实现，但不允许升级已经开始后提交旧版本锁。
    const stage = await Promise.race([
      updateEntered.promise.then(() => 'preparing' as const),
      updateOutcome.then(() => 'settled' as const)
    ])
    finishRead.resolve()
    try {
      if (stage === 'settled') {
        expect((await updateOutcome).error).toMatchObject({ code: 'invalid-state' })
        expect((await lockOutcome).value).toMatchObject({ version: '1.1.0' })
      } else {
        expect((await lockOutcome).error).toMatchObject({ code: 'invalid-state' })
        expect((await stateStore.read(instance.id)).versionLocks[NAME]).toBeUndefined()
      }
    } finally {
      finishUpdate.resolve()
      await updateOutcome
      await lockOutcome
    }
    if (stage === 'preparing') {
      expect((await updateOutcome).error).toBeNull()
      expect((await manager.list(instance)).find((item) => item.name === NAME)?.version).toBe(
        '1.2.0'
      )
    }
  })

  it('file 来源安装确定失败且原包未变：恢复原启用态', async () => {
    // 替换场景：来源包已在加载清单里，Hub 先停用它再 add；add 确定失败后必须放回去。
    const run = fakeRun(
      undefined,
      JSON.stringify([
        {
          name: 'dsh-profile-web',
          dependencies: {
            'source-plugin': {
              from: 'file:/old/source-plugin',
              version: '1.1.0',
              path: '/node_modules/source-plugin'
            }
          }
        }
      ])
    )
    const bundles = fakeBundles({
      bundles: ['base', 'source-plugin'],
      dependencies: ['source-plugin']
    })
    const manager = createPluginManager({
      ...baseOptions(run),
      bundleStore: bundles.store,
      readManifest: (dir) =>
        dir.includes('free-search') || dir.includes('source-plugin')
          ? { ...FREE_SEARCH_MANIFEST, name: 'source-plugin', version: '1.2.0' }
          : null,
      runManagedPlugin: vi.fn(async () => {
        throw new ManagedPluginCommandError('managed-failed', 'package manager refused')
      })
    })
    await expect(
      manager.install(
        localInstance({ id: 'source-failure-restore' }),
        'file:/test-artifacts/dsh-free-search'
      )
    ).rejects.toMatchObject({ reason: 'managed-failed' })
    // 旧来源插件先被移出加载清单，失败后按原样放回。
    expect(bundles.calls).toEqual([
      { name: 'source-plugin', enabled: false },
      { name: 'source-plugin', enabled: true }
    ])
    expect(bundles.current.bundles).toEqual(['base', 'source-plugin'])
  })

  it('上下文复核不看运行信息回写：runCommand 变更放行，launcher 变更拒绝', async () => {
    const run = fakeRun()
    let current = localInstance({ id: 'context-identity', runCommand: 'dsh web --port 3081' })
    const manager = createPluginManager({
      ...baseOptions(run),
      bundleStore: fakeBundles({ bundles: ['base'], dependencies: [NAME, 'dsh-free-search'] })
        .store,
      getCurrentInstance: async () => current
    })
    const instance = localInstance({ id: 'context-identity' })
    await expect(
      manager.install(instance, 'file:/test-artifacts/dsh-free-search')
    ).resolves.toMatchObject({ application: 'restart-required' })
    current = localInstance({ id: 'context-identity', launcher: 'dush' })
    await expect(
      manager.install(instance, 'file:/test-artifacts/dsh-free-search')
    ).rejects.toMatchObject({ code: 'invalid-state' })
  })

  it('file 来源路径末尾像旧插件包名，仍只能启用实际新加入的来源包', async () => {
    const run = fakeRun()
    const bundles = fakeBundles({
      bundles: ['base'],
      dependencies: [NAME, 'dsh-free-search']
    })
    const manager = createPluginManager({ ...baseOptions(run), bundleStore: bundles.store })
    const instance = localInstance({ id: 'source-suffix-identity' })
    await expect(
      manager.install(instance, 'file:/test-artifacts/dsh-free-search')
    ).resolves.toMatchObject({ application: 'restart-required' })
    expect(bundles.calls).toEqual([
      { name: 'source-plugin', enabled: false },
      { name: 'source-plugin', enabled: true }
    ])
    expect(bundles.current.bundles).toEqual(['base', 'source-plugin'])
    expect(
      (await manager.list(instance)).find((item) => item.name === 'dsh-free-search')
    ).toMatchObject({ version: '0.4.39', enabled: false })
    expect(
      (await manager.list(instance)).find((item) => item.name === 'source-plugin')
    ).toMatchObject({ version: '1.2.0', enabled: true })
  })
})
