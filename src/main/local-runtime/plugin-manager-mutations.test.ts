import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ManagedPluginCommandError } from './plugin-managed-command'
import { createPluginManager, profileHasHmr, type PluginManagerOptions } from './plugin-manager'
import type { ProfileBundleStore } from './profile-bundles'
import {
  baseOptions,
  fakeBundles,
  fakeMetadata,
  fakeRun,
  localInstance,
  okResult,
  tempRoots
} from './plugin-manager.testkit'

const NAME = '@xbzbing/dsh-git-panel'

describe('createPluginManager mutations', () => {
  it.each([
    { kind: 'source-install', mode: 'offline' },
    { kind: 'source-install', mode: 'live' },
    { kind: 'remove', mode: 'offline' },
    { kind: 'remove', mode: 'live' }
  ] as const)(
    '$mode $kind legacy admission cannot change manifests, dispatch packages or stop an instance',
    async ({ kind, mode }) => {
      const run = fakeRun()
      const options = baseOptions(run)
      const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
      const release = vi.fn()
      const assertCurrent = vi.fn(async () => undefined)
      const prepareRuntime = vi.fn(async () => release)
      const executeLiveAuxiliary = vi.fn(async () => ({
        application: 'applied' as const,
        hasHostSide: true
      }))
      const assertPnpmProfile = vi.fn(async () => {
        throw new Error('legacy profile')
      })
      const acquireProfile: NonNullable<PluginManagerOptions['acquireProfile']> = async () =>
        mode === 'live'
          ? {
              mode,
              profileDir: '/fixture-profile',
              accessUrl: 'http://127.0.0.1:12345/',
              port: 12345,
              version: '0.1.7-rc.2',
              assertCurrent,
              release
            }
          : { mode, profileDir: '/fixture-profile', assertCurrent, release }
      const manager = createPluginManager({
        ...options,
        bundleStore: bundles.store,
        acquireProfile,
        prepareRuntime,
        executeLiveAuxiliary,
        assertPnpmProfile
      })
      await expect(
        kind === 'remove'
          ? manager.remove(localInstance(), NAME)
          : manager.install(localInstance(), 'github:owner/plugin')
      ).rejects.toThrow('legacy profile')
      expect(assertPnpmProfile).toHaveBeenCalledWith(
        '/fixture-profile',
        '/runtimes/dsh-0.1.7-rc.2/bin.js'
      )
      expect(assertCurrent.mock.invocationCallOrder[0]).toBeLessThan(
        assertPnpmProfile.mock.invocationCallOrder[0]!
      )
      expect(
        run.mock.calls.some(([, args]) => args.includes('add') || args.includes('remove'))
      ).toBe(false)
      expect(bundles.calls).toEqual([])
      expect(bundles.current.bundles).toEqual([NAME])
      expect(options.runManagedPlugin).not.toHaveBeenCalled()
      expect(prepareRuntime).not.toHaveBeenCalled()
      expect(executeLiveAuxiliary).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
    }
  )

  it.each(['source-install', 'remove'] as const)(
    'custom live %s executors cannot bypass admission revalidation',
    async (kind) => {
      const run = fakeRun()
      const release = vi.fn()
      const executeLiveAuxiliary = vi.fn(async () => ({
        application: 'applied' as const,
        hasHostSide: true
      }))
      const assertPnpmProfile = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('layout changed'))
      const manager = createPluginManager({
        ...baseOptions(run),
        assertPnpmProfile,
        executeLiveAuxiliary,
        acquireProfile: async () => ({
          mode: 'live',
          profileDir: '/fixture-profile',
          accessUrl: 'http://127.0.0.1:12345/',
          port: 12345,
          version: '0.1.7-rc.2',
          assertCurrent: async () => undefined,
          release
        })
      })
      await expect(
        kind === 'remove'
          ? manager.remove(localInstance(), NAME)
          : manager.install(localInstance(), 'github:owner/plugin')
      ).rejects.toThrow('layout changed')
      expect(assertPnpmProfile).toHaveBeenCalledTimes(2)
      expect(executeLiveAuxiliary).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
    }
  )

  it.each(['source-install', 'remove'] as const)(
    'offline %s does not restore selection when a dispatch-time guard rejects',
    async (kind) => {
      const run = fakeRun()
      const options = baseOptions(run)
      const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
      const assertPnpmProfile = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('layout changed'))
      const manager = createPluginManager({
        ...options,
        bundleStore: bundles.store,
        assertPnpmProfile,
        readManifest: (dir) =>
          dir === resolve('/fixture/source')
            ? { name: NAME, version: '1.2.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }
            : options.readManifest!(dir)
      })
      await expect(
        kind === 'remove'
          ? manager.remove(localInstance(), NAME)
          : manager.install(localInstance(), 'file:/fixture/source')
      ).rejects.toThrow('layout changed')
      expect(bundles.calls).toEqual([{ name: NAME, enabled: false }])
      expect(options.runManagedPlugin).not.toHaveBeenCalled()
      expect(
        run.mock.calls.some(([, args]) => args.includes('add') || args.includes('remove'))
      ).toBe(false)
    }
  )

  it('upgrade：缓存准备完成后移除旧版本，再 add 精确版本，返回 host 半', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const result = await manager.upgrade(localInstance(), '@xbzbing/dsh-git-panel', '1.2.0')
    expect(result.hasHostSide).toBe(true)
    const mutations = run.mock.calls
      .map(([, args]) => args)
      .filter(
        (args) => !args.includes('store') && (args.includes('add') || args.includes('remove'))
      )
    // 缓存准备不是安装；没有真实 HMR 回执时，切换结果只能要求重启。
    expect(result.application).toBe('restart-required')
    expect(mutations.map((args) => (args.includes('remove') ? 'remove' : 'add'))).toEqual([
      'remove',
      'add'
    ])
    expect(mutations[0]).toContain('@xbzbing/dsh-git-panel')
    expect(mutations[1]).toContain('@xbzbing/dsh-git-panel@1.2.0')
    expect(mutations[1]).toContain('--save-exact')
  })

  it('upgrade（HMR）：新版本安装失败 → 装回旧版本后报错', async () => {
    const run = fakeRun((args) => {
      if (args.includes('view')) return fakeMetadata(args)
      if (
        args.includes('add') &&
        !args.includes('store') &&
        args.includes('@xbzbing/dsh-git-panel@1.2.0')
      ) {
        return { code: 1, stdout: '', stderr: 'ERR_PNPM_FETCH_500 boom' }
      }
      return okResult()
    })
    const manager = createPluginManager(baseOptions(run))
    await expect(
      manager.upgrade(localInstance(), '@xbzbing/dsh-git-panel', '1.2.0')
    ).rejects.toThrow(/已恢复旧版本 1\.1\.0/)
    // 回滚 = 用旧版本再 add 一次（与 updateBundle 的 restore 同口径）。
    const addCalls = run.mock.calls.map(([, args]) => args).filter((args) => args.includes('add'))
    expect(addCalls[addCalls.length - 1]).toContain('@xbzbing/dsh-git-panel@1.1.0')
  })

  it('upgrade（HMR）：新版本安装失败且旧版本恢复也失败 → 报错说明插件可能已不在 profile', async () => {
    const run = fakeRun((args) => {
      if (args.includes('view')) return fakeMetadata(args)
      if (args.includes('add') && !args.includes('store'))
        return { code: 1, stdout: '', stderr: 'registry down' }
      return okResult()
    })
    const manager = createPluginManager(baseOptions(run))
    await expect(
      manager.upgrade(localInstance(), '@xbzbing/dsh-git-panel', '1.2.0')
    ).rejects.toThrow(/更新失败且恢复失败，插件实际状态需人工确认/)
    expect(
      run.mock.calls.filter(([, args]) => args.includes('add') && !args.includes('store'))
    ).toHaveLength(2)
  })

  it('upgrade（HMR）：升级前已禁用的插件，升级后仍为禁用（重新移出加载清单）', async () => {
    const run = fakeRun()
    const bundles = fakeBundles({
      // 依赖在、加载清单外 = 已禁用。
      bundles: ['@deepseek-ai/dsh-base'],
      dependencies: ['@xbzbing/dsh-git-panel']
    })
    const manager = createPluginManager({ ...baseOptions(run), bundleStore: bundles.store })
    const result = await manager.upgrade(localInstance(), '@xbzbing/dsh-git-panel', '1.2.0')
    expect(result.application).toBe('restart-required')
    expect(bundles.calls).toEqual([
      { name: '@xbzbing/dsh-git-panel', enabled: false },
      { name: '@xbzbing/dsh-git-panel', enabled: false }
    ])
    expect(bundles.current.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(bundles.current.dependencies).toEqual(['@xbzbing/dsh-git-panel'])
  })

  it('upgrade：列表读不出已装版本 → 严格拒绝，不移除也不覆盖安装', async () => {
    // demo-plugin 没有可读的 manifest：列表里版本落到 '—'，也就无从移除与回滚。
    const run = fakeRun(
      '',
      JSON.stringify([
        {
          name: 'dsh-profile-web',
          dependencies: { 'demo-plugin': { from: 'demo-plugin' } }
        }
      ])
    )
    const manager = createPluginManager(baseOptions(run))
    // 未知旧版本不能制定可验证的恢复计划，因此不能覆盖安装。
    await expect(manager.upgrade(localInstance(), 'demo-plugin', '1.2.0')).rejects.toThrow(
      /可确认的已装版本/
    )
    expect(run.mock.calls.some(([, args]) => args.includes('remove'))).toBe(false)
    expect(run.mock.calls.some(([, args]) => args.includes('add'))).toBe(false)
    expect(
      (await manager.list(localInstance())).find((item) => item.name === 'demo-plugin')?.version
    ).toBe('—')
  })

  it('upgrade：显式版本 add name@version，返回 host 半', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const result = await manager.upgrade(localInstance(), '@xbzbing/dsh-git-panel', '1.2.0')
    expect(result.hasHostSide).toBe(true)
    const addCall = run.mock.calls.find(
      ([, args]) => args.includes('add') && !args.includes('store')
    )!
    expect(addCall[1]).toContain('@xbzbing/dsh-git-panel@1.2.0')
  })

  it('remove 确定失败且原包未变：恢复原启用态', async () => {
    const run = fakeRun()
    const bundles = fakeBundles({
      bundles: ['base', NAME],
      dependencies: [NAME, 'dsh-free-search']
    })
    const manager = createPluginManager({
      ...baseOptions(run),
      bundleStore: bundles.store,
      runManagedPlugin: vi.fn(async () => {
        throw new ManagedPluginCommandError('managed-failed', 'package manager refused')
      })
    })
    await expect(
      manager.remove(localInstance({ id: 'remove-failure' }), NAME)
    ).rejects.toMatchObject({ reason: 'managed-failed' })
    expect(bundles.calls).toEqual([
      { name: NAME, enabled: false },
      { name: NAME, enabled: true }
    ])
    expect(bundles.current.bundles).toEqual(['base', NAME])
  })

  it('remove：卸载前判 host 半', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const result = await manager.remove(localInstance(), '@xbzbing/dsh-git-panel')
    expect(result.hasHostSide).toBe(true)
    const removeCall = run.mock.calls.find(([, args]) => args.includes('remove'))!
    expect(removeCall[1]).toContain('remove')
    expect(removeCall[1]).toContain('@xbzbing/dsh-git-panel')
  })

  it('remove：回执绑定调用方操作标识，同意图不重复卸载，不同目标不能复用标识', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const instance = localInstance()
    const operationId = 'dc2b5b96-9a8c-4b5e-8a7a-37d4e5d69547'
    const result = await manager.remove(instance, NAME, { operationId })
    expect(await manager.operations(instance)).toEqual([
      expect.objectContaining({ operationId, name: NAME, kind: 'remove', phase: 'done' })
    ])
    const mutations = run.mock.calls.filter(([, args]) => args.includes('remove')).length
    expect(await manager.remove(instance, NAME, { operationId })).toEqual(result)
    expect(run.mock.calls.filter(([, args]) => args.includes('remove'))).toHaveLength(mutations)
    await expect(manager.remove(instance, 'other-plugin', { operationId })).rejects.toMatchObject({
      code: 'invalid-input'
    })
  })

  it('profileHasHmr：web profile 与含 web-app bundle 的 profile 有 HMR，其余保守为无', () => {
    expect(profileHasHmr('web', null)).toBe(true)
    expect(profileHasHmr('my-web', ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])).toBe(
      true
    )
    expect(profileHasHmr('headless', ['@deepseek-ai/dsh-base'])).toBe(false)
    expect(profileHasHmr('custom', null)).toBe(false)
  })

  it('install（web/HMR）：全新安装和替换都需重启，不以 profile 名猜测热生效', async () => {
    const run = fakeRun()
    // 全新包名：before 里没有 new-plugin
    const fresh = createPluginManager({
      ...baseOptions(run),
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    expect((await fresh.install(localInstance(), 'new-plugin')).application).toBe(
      'restart-required'
    )

    // 已装包名（重装/替换）：仅磁盘写入成功，不代表运行中宿主已经加载新版本。
    const replace = createPluginManager({
      ...baseOptions(run),
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    expect(
      (await replace.install(localInstance(), '@xbzbing/dsh-git-panel@1.2.0')).application
    ).toBe('restart-required')
  })

  it('install：无 HMR 的 profile → 即使全新包名也需重启', async () => {
    const run = fakeRun()
    const manager = createPluginManager({
      ...baseOptions(run),
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    const instance = localInstance({ profile: 'headless' })
    expect((await manager.install(instance, 'new-plugin')).application).toBe('restart-required')
  })

  it('upgrade：web 与 headless 都需重启，安全切换不伪造 HMR 回执', async () => {
    const run = fakeRun()
    // web profile（默认）：没有运行中模块加载回执，只报告需要重启。
    const web = createPluginManager({ ...baseOptions(run) })
    const webResult = await web.upgrade(localInstance(), '@xbzbing/dsh-git-panel', '1.2.0')
    expect(webResult.application).toBe('restart-required')

    // 无 HMR 的 profile：包已装但宿主无法热重载 → 需重启。
    const headless = createPluginManager({
      ...baseOptions(fakeRun()),
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    const headlessResult = await headless.upgrade(
      localInstance({ profile: 'headless' }),
      '@xbzbing/dsh-git-panel',
      '1.2.0'
    )
    expect(headlessResult.application).toBe('restart-required')
  })

  it('remove：安全停止后保存卸载结果，不以 profile 名推断热生效', async () => {
    const run = fakeRun()
    const web = createPluginManager({
      ...baseOptions(fakeRun()),
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    expect((await web.remove(localInstance(), '@xbzbing/dsh-git-panel')).application).toBe(
      'restart-required'
    )

    const headless = createPluginManager({
      ...baseOptions(run),
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    expect(
      (await headless.remove(localInstance({ profile: 'headless' }), '@xbzbing/dsh-git-panel'))
        .application
    ).toBe('restart-required')
  })

  it('install：profile 层 patch 显式关闭 HMR → 全新安装也要重启（保守覆盖启发式）', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'plugin-manager-hmr-'))
    tempRoots.push(dataRoot)
    // profile 'web' 本会被启发式判为有 HMR，但用户层 patch 显式关掉了它。
    const profileDir = join(dataRoot, 'homes', 'inst-1', 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'cordis.patch.yml'), '- id: hmr\n  disabled: true\n', 'utf8')

    const run = fakeRun()
    const manager = createPluginManager({
      ...baseOptions(run),
      dataRoot,
      bundleStore: fakeBundles({
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
        dependencies: ['@xbzbing/dsh-git-panel']
      }).store
    })
    expect((await manager.install(localInstance(), 'new-plugin')).application).toBe(
      'restart-required'
    )
  })

  it('install：spec 原样透传给 add', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    await manager.install(localInstance(), 'github:owner/repo')
    const addCall = run.mock.calls.find(([, args]) => args.includes('add'))!
    expect(addCall[1]).toContain('github:owner/repo')
  })
})

describe('createPluginManager install：安装后启用', () => {
  const GIT_PANEL = '@xbzbing/dsh-git-panel'

  it('install(enable:false)：切换前禁用真实包名，安装后仍禁用；缺省恢复原启用态', async () => {
    const order: string[] = []
    const run = fakeRun((args) => {
      if (args.includes('view')) return fakeMetadata(args)
      if (args.includes('add') && !args.includes('store')) order.push('add')
      return okResult()
    })
    const bundles = fakeBundles({
      bundles: ['@deepseek-ai/dsh-base', GIT_PANEL],
      dependencies: [GIT_PANEL]
    })
    const store: ProfileBundleStore = {
      read: bundles.store.read,
      setEnabled: async (dir: string, name: string, enabled: boolean, insertAt?: number) => {
        order.push('setEnabled')
        return bundles.store.setEnabled(dir, name, enabled, insertAt)
      }
    }
    const manager = createPluginManager({ ...baseOptions(run), bundleStore: store })
    await manager.install(localInstance(), `${GIT_PANEL}@1.2.0`, { enable: false })

    expect(order).toEqual(['setEnabled', 'add', 'setEnabled'])
    expect(bundles.calls).toEqual([
      { name: GIT_PANEL, enabled: false, insertAt: 1 },
      { name: GIT_PANEL, enabled: false, insertAt: 1 }
    ])
    // 落到「已禁用」：移出 bundles，保留 dependency。
    expect(bundles.current.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(bundles.current.dependencies).toEqual([GIT_PANEL])

    // enable 缺省：切换期间禁用，成功验证后恢复原清单顺序。
    const untouched = fakeBundles({
      bundles: ['@deepseek-ai/dsh-base', GIT_PANEL],
      dependencies: [GIT_PANEL]
    })
    const defaultManager = createPluginManager({
      ...baseOptions(fakeRun()),
      bundleStore: untouched.store
    })
    await defaultManager.install(localInstance(), `${GIT_PANEL}@1.2.0`)
    expect(untouched.calls).toEqual([
      { name: GIT_PANEL, enabled: false, insertAt: 1 },
      { name: GIT_PANEL, enabled: true, insertAt: 1 }
    ])
    expect(untouched.current.bundles).toEqual(['@deepseek-ai/dsh-base', GIT_PANEL])
  })

  it('install(enable:false)：纯 client 或未确认包名不能假定安装成功，不改加载清单', async () => {
    const clientOnlyList = JSON.stringify([
      {
        name: 'dsh-profile-web',
        dependencies: {
          'client-only': {
            from: 'client-only',
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/client-only/-/client-only-1.0.0.tgz',
            path: '/node_modules/client-only'
          }
        }
      }
    ])
    const run = fakeRun((args) => {
      if (!args.includes('view')) return okResult()
      return JSON.stringify({ ...JSON.parse(fakeMetadata(args)), dsh: { client: true } })
    }, clientOnlyList)
    const bundles = fakeBundles({ bundles: [], dependencies: ['client-only'] })
    const manager = createPluginManager({ ...baseOptions(run), bundleStore: bundles.store })

    // bundle 安装入口要求可验证的 bundle 声明，不再对纯 client/缺失包名返回假成功。
    await expect(
      manager.install(localInstance(), 'client-only', { enable: false })
    ).rejects.toThrow(/bundle/)
    expect(
      (await manager.list(localInstance())).find((item) => item.name === 'client-only')?.hasHostSide
    ).toBe(false)
    expect(bundles.calls).toEqual([])

    await expect(
      manager.install(localInstance(), 'brand-new-plugin', { enable: false })
    ).rejects.toThrow(/bundle/)
    expect(bundles.calls).toEqual([])
    expect(run.mock.calls.some(([, args]) => args.includes('add'))).toBe(false)
  })
})
