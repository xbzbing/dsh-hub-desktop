import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createPluginManager, type PluginManagerOptions } from './plugin-manager'
import { createPluginArtifactPreparer } from './plugin-artifacts'
import { wrap } from '../ipc/ipc-utils'
import {
  LIST_JSON,
  baseOptions,
  fakeBundles,
  fakeMetadata,
  fakeRun,
  localInstance,
  okResult,
  type StubAnswer,
  type StatefulRun
} from './plugin-manager.testkit'

const NAME = '@xbzbing/dsh-git-panel'
const TARGET = `${NAME}@1.2.0`

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function setup(view?: StubAnswer, list = LIST_JSON) {
  const run = fakeRun(view, list)
  const base = baseOptions(run)
  if (!base.runManagedPlugin) throw new Error('测试必须注入 managed 操作')
  const managed = vi.fn(base.runManagedPlugin)
  const release = vi.fn()
  const dispose = vi.fn(async () => undefined)
  const artifact = {
    path: '/test-artifacts/target.tgz',
    integrity: 'sha512-test-artifact',
    dispose
  }
  const prepare = vi.fn(async () => artifact)
  const lease = vi.fn<NonNullable<PluginManagerOptions['prepareRuntime']>>(async () => release)
  const options: PluginManagerOptions = {
    ...base,
    runManagedPlugin: managed,
    artifactPreparer: { prepare },
    prepareRuntime: lease
  }
  return { run, managed, release, dispose, artifact, prepare, lease, options }
}

function writes(run: StatefulRun): string[][] {
  return run.mock.calls
    .map(([, args]) => args)
    .filter((args) => !args.includes('store') && (args.includes('add') || args.includes('remove')))
}

async function removePreparationTestRoot(root: string): Promise<void> {
  const allowed = await realpath(tmpdir())
  if (dirname(root) !== allowed || !root.startsWith(join(allowed, 'hub-preparation-failure-'))) {
    throw new Error('Refuse cleanup outside the isolated preparation test root')
  }
  await rm(root, { recursive: true, force: true })
}

describe('plugin update executor through manager', () => {
  it.each(['offline', 'live', 'legacy-adapter'] as const)(
    '%s admission fails before selection, installation, live execution or stopping',
    async (mode) => {
      const fixture = setup()
      const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
      const assertCurrent = vi.fn(async () => undefined)
      const executeLive = vi.fn(async () => ({
        application: 'applied' as const,
        hasHostSide: true
      }))
      const assertPnpmProfile = vi.fn(async () => {
        throw new Error('legacy profile requires manual migration')
      })
      const manager = createPluginManager({
        ...fixture.options,
        bundleStore: bundles.store,
        assertPnpmProfile,
        executeLive,
        ...(mode === 'legacy-adapter'
          ? {}
          : {
              acquireProfile: async () =>
                mode === 'offline'
                  ? {
                      mode,
                      profileDir: '/fixture-profile',
                      assertCurrent,
                      release: fixture.release
                    }
                  : {
                      mode,
                      profileDir: '/fixture-profile',
                      accessUrl: 'http://127.0.0.1:12345/',
                      port: 12345,
                      version: '0.1.7-rc.2',
                      assertCurrent,
                      release: fixture.release
                    }
            })
      })
      await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
        'manual migration'
      )
      expect(assertPnpmProfile).toHaveBeenCalledWith(
        mode === 'legacy-adapter'
          ? resolve(join(fixture.options.dataRoot, 'homes', 'inst-1', 'profiles', 'web'))
          : '/fixture-profile',
        '/runtimes/dsh-0.1.7-rc.2/bin.js'
      )
      if (mode !== 'legacy-adapter') {
        expect(assertCurrent.mock.invocationCallOrder[0]).toBeLessThan(
          assertPnpmProfile.mock.invocationCallOrder[0]!
        )
        expect(fixture.lease).not.toHaveBeenCalled()
      } else
        expect(fixture.lease).toHaveBeenCalledWith(expect.anything(), false, expect.any(Function))
      expect(executeLive).not.toHaveBeenCalled()
      expect(writes(fixture.run)).toEqual([])
      expect(bundles.calls).toEqual([])
      expect(bundles.current.bundles).toEqual([NAME])
      expect(fixture.release).toHaveBeenCalledOnce()
      expect(fixture.dispose).toHaveBeenCalledOnce()
      expect(fixture.managed.mock.calls.every(([, args]) => args[0] === 'store')).toBe(true)
    }
  )

  it('an injected live executor cannot bypass guard revalidation or receive an untrusted entry', async () => {
    const fixture = setup()
    const executeLive = vi.fn(async () => ({ application: 'applied' as const, hasHostSide: true }))
    const assertPnpmProfile = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('layout changed'))
    const manager = createPluginManager({
      ...fixture.options,
      assertPnpmProfile,
      executeLive,
      acquireProfile: async () => ({
        mode: 'live',
        profileDir: '/fixture-profile',
        accessUrl: 'http://127.0.0.1:12345/',
        port: 12345,
        version: '0.1.7-rc.2',
        assertCurrent: async () => undefined,
        release: fixture.release
      })
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow('layout changed')
    expect(executeLive).not.toHaveBeenCalled()
    expect(assertPnpmProfile).toHaveBeenCalledTimes(2)
    expect(writes(fixture.run)).toEqual([])
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('an accepted live request carries only the resolved DSH entry to its executor', async () => {
    const fixture = setup()
    const executeLive = vi.fn(async () => ({ application: 'applied' as const, hasHostSide: true }))
    const assertPnpmProfile = vi.fn(async () => undefined)
    const manager = createPluginManager({
      ...fixture.options,
      assertPnpmProfile,
      executeLive,
      acquireProfile: async () => ({
        mode: 'live',
        profileDir: '/fixture-profile',
        accessUrl: 'http://127.0.0.1:12345/',
        port: 12345,
        version: '0.1.7-rc.2',
        assertCurrent: async () => undefined,
        release: fixture.release
      })
    })
    await manager.upgrade(localInstance(), NAME, '1.2.0')
    expect(executeLive).toHaveBeenCalledWith(
      expect.objectContaining({ entry: '/runtimes/dsh-0.1.7-rc.2/bin.js' }),
      expect.anything()
    )
    expect(assertPnpmProfile).toHaveBeenCalledWith(
      '/fixture-profile',
      '/runtimes/dsh-0.1.7-rc.2/bin.js'
    )
  })

  it('运行中的 dsh 与解析到的入口版本不一致时按原因拒绝并记日志', async () => {
    const fixture = setup()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const executeLive = vi.fn(async () => ({ application: 'applied' as const, hasHostSide: true }))
    const manager = createPluginManager({
      ...fixture.options,
      assertPnpmProfile: vi.fn(async () => undefined),
      executeLive,
      acquireProfile: async () => ({
        mode: 'live',
        profileDir: '/fixture-profile',
        accessUrl: 'http://127.0.0.1:12345/',
        port: 12345,
        version: '0.1.7-alpha.9',
        assertCurrent: async () => undefined,
        release: fixture.release
      })
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      '运行中的 dsh 0.1.7-alpha.9 与当前解析到的入口 0.1.7-rc.2 不一致'
    )
    expect(executeLive).not.toHaveBeenCalled()
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(
      '[plugin-lease] rejected check=%s instance=%s evidence=%o',
      'live-version-mismatch',
      localInstance().id,
      { running: '0.1.7-alpha.9', entry: '0.1.7-rc.2' }
    )
    expect(writes(fixture.run)).toEqual([])
    warn.mockRestore()
  })

  it('a rejected second layout read does not dispatch a package command or enter recovery writes', async () => {
    const fixture = setup()
    const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
    const assertPnpmProfile = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('layout changed'))
    const manager = createPluginManager({
      ...fixture.options,
      bundleStore: bundles.store,
      assertPnpmProfile
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow('layout changed')
    expect(writes(fixture.run)).toEqual([])
    expect(bundles.calls).toEqual([{ name: NAME, enabled: false, insertAt: 0 }])
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('guard failure after an earlier removal never attempts an add, restore or extra selection', async () => {
    const fixture = setup()
    const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
    const assertPnpmProfile = vi.fn(async () => {
      if (writes(fixture.run).length > 0) throw new Error('layout changed after removal')
    })
    const manager = createPluginManager({
      ...fixture.options,
      bundleStore: bundles.store,
      assertPnpmProfile
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      'layout changed after removal'
    )
    expect(writes(fixture.run).map((args) => (args.includes('remove') ? 'remove' : 'add'))).toEqual(
      ['remove']
    )
    expect(bundles.calls).toEqual([{ name: NAME, enabled: false, insertAt: 0 }])
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('restoration admission failure is not caught and converted into more restoration writes', async () => {
    const fixture = setup((args) =>
      args.includes('view')
        ? fakeMetadata(args)
        : args.includes('add') && !args.includes('store')
          ? { code: 1, stdout: '', stderr: 'install refused' }
          : okResult()
    )
    const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
    const assertPnpmProfile = vi.fn(async () => {
      if (writes(fixture.run).length > 1) throw new Error('legacy layout detected during recovery')
    })
    const manager = createPluginManager({
      ...fixture.options,
      bundleStore: bundles.store,
      assertPnpmProfile
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      'legacy layout detected during recovery'
    )
    expect(writes(fixture.run).map((args) => (args.includes('remove') ? 'remove' : 'add'))).toEqual(
      ['remove', 'add']
    )
    expect(bundles.calls).toEqual([{ name: NAME, enabled: false, insertAt: 0 }])
  })

  it('运行中官方更新不要求独立离线 operations，也不调用停止适配或写 profile', async () => {
    const fixture = setup()
    const acquireProfile = vi.fn(async () => ({
      mode: 'live' as const,
      profileDir: '/fixture-profile',
      accessUrl: 'http://127.0.0.1:12345/',
      port: 12345,
      version: '0.1.7-rc.2',
      assertCurrent: vi.fn(async () => undefined),
      release: fixture.release
    }))
    const executeLive = vi.fn(async () => ({ application: 'applied' as const, hasHostSide: true }))
    const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
    const manager = createPluginManager({
      ...fixture.options,
      bundleStore: bundles.store,
      supportsManagedProbe: async () => false,
      acquireProfile,
      executeLive
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).resolves.toEqual({
      hasHostSide: true,
      application: 'applied'
    })
    expect(acquireProfile).toHaveBeenCalledOnce()
    expect(executeLive).toHaveBeenCalledOnce()
    expect(fixture.lease).not.toHaveBeenCalled()
    expect(fixture.managed).not.toHaveBeenCalled()
    expect(writes(fixture.run)).toEqual([])
    expect(bundles.calls).toEqual([])
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(fixture.dispose).toHaveBeenCalledOnce()
  })

  it('运行中官方接口拒绝后不回退到离线写入或请求停止实例', async () => {
    const fixture = setup()
    const executeLive = vi.fn(async () => {
      throw new Error('live service unavailable')
    })
    const manager = createPluginManager({
      ...fixture.options,
      acquireProfile: async () => ({
        mode: 'live',
        profileDir: '/fixture-profile',
        accessUrl: 'http://127.0.0.1:12345/',
        port: 12345,
        version: '0.1.7-rc.2',
        assertCurrent: async () => undefined,
        release: fixture.release
      }),
      executeLive
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      'live service unavailable'
    )
    expect(executeLive).toHaveBeenCalledOnce()
    expect(fixture.lease).not.toHaveBeenCalled()
    expect(writes(fixture.run)).toEqual([])
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('缓存只准备包体，获得租约之后才写 profile；精确安装与恢复加载顺序', async () => {
    const fixture = setup()
    const bundles = fakeBundles({ bundles: ['before', NAME, 'after'], dependencies: [NAME] })
    const manager = createPluginManager({ ...fixture.options, bundleStore: bundles.store })
    fixture.lease.mockImplementation(async () => {
      expect(writes(fixture.run)).toEqual([])
      expect(
        (await manager.list(localInstance())).find((item) => item.name === NAME)?.version
      ).toBe('1.1.0')
      expect(bundles.calls).toEqual([])
      return fixture.release
    })

    const result = await manager.upgrade(localInstance(), NAME, '1.2.0')
    expect(result).toEqual({ application: 'restart-required', hasHostSide: true })
    const calls = fixture.managed.mock.calls
    expect(calls.map(([, args]) => args[0])).toEqual(['store', 'store', 'store', 'remove', 'add'])
    expect(calls[0]?.[1]).toEqual([
      'store',
      'add',
      'file:/test-artifacts/target.tgz',
      '--ignore-scripts'
    ])
    expect(calls[1]?.[1]).toEqual(['store', 'add', TARGET, '--ignore-scripts'])
    expect(calls[2]?.[1]).toEqual(['store', 'add', `${NAME}@1.1.0`, '--ignore-scripts'])
    for (const call of calls.slice(0, 3))
      expect(call[4]).toMatchObject({ ignoreScripts: true, signal: expect.any(AbortSignal) })
    expect(calls[4]?.[1]).toEqual(['add', TARGET, '--save-exact'])
    expect(calls[4]?.[4]).toMatchObject({
      expected: { name: NAME, version: '1.2.0' },
      ignoreScripts: false
    })
    expect(calls[4]?.[4]?.signal).toBeUndefined()
    expect(bundles.calls).toEqual([
      { name: NAME, enabled: false, insertAt: 1 },
      { name: NAME, enabled: true, insertAt: 1 }
    ])
    expect(bundles.current.bundles).toEqual(['before', NAME, 'after'])
    expect((await manager.list(localInstance())).find((item) => item.name === NAME)?.version).toBe(
      '1.2.0'
    )
    expect(fixture.dispose).toHaveBeenCalledOnce()
    expect(fixture.release).toHaveBeenCalledOnce()
    expect((await manager.operations(localInstance()))[0]).toMatchObject({
      phase: 'done',
      canCancel: false,
      result
    })
  })

  it.each(['artifact', 'target-cache', 'old-cache'])(
    '%s 准备失败不停止、不删除旧插件',
    async (failure) => {
      const fixture = setup((args) => {
        if (args.includes('view')) return fakeMetadata(args)
        if (
          args.includes('store') &&
          ((failure === 'target-cache' && args.some((arg) => arg.startsWith('file:'))) ||
            (failure === 'old-cache' && args.includes(`${NAME}@1.1.0`)))
        )
          return { code: 1, stdout: '', stderr: 'cache unavailable' }
        return okResult()
      })
      if (failure === 'artifact')
        fixture.prepare.mockRejectedValueOnce(new Error('cache unavailable'))
      const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
      const manager = createPluginManager({ ...fixture.options, bundleStore: bundles.store })
      await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
        'cache unavailable'
      )
      expect(fixture.lease).not.toHaveBeenCalled()
      expect(fixture.release).not.toHaveBeenCalled()
      expect(writes(fixture.run)).toEqual([])
      expect(bundles.calls).toEqual([])
      expect(
        (await manager.list(localInstance())).find((item) => item.name === NAME)?.version
      ).toBe('1.1.0')
      expect(fixture.dispose).toHaveBeenCalledTimes(failure === 'artifact' ? 0 : 1)
    }
  )

  it.each([
    { stage: 'metadata', resource: '版本元数据' },
    { stage: 'tarball', resource: '插件包体' }
  ])('默认 $stage 取数失败反馈为 io-error 且不进入包切换', async ({ stage, resource }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'hub-preparation-failure-')))
    try {
      const fixture = setup()
      const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
      const acquireProfile = vi.fn()
      const executeLive = vi.fn()
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
        if (stage === 'tarball' && String(request).endsWith('/1.2.0')) {
          return new Response(
            JSON.stringify({
              name: NAME,
              version: '1.2.0',
              dist: {
                tarball:
                  'https://registry.npmjs.org/@xbzbing/dsh-git-panel/-/dsh-git-panel-1.2.0.tgz',
                integrity: `sha512-${Buffer.alloc(64).toString('base64')}`
              }
            })
          )
        }
        throw new TypeError('fetch failed: sensitive upstream details')
      })
      try {
        const manager = createPluginManager({
          ...fixture.options,
          artifactPreparer: createPluginArtifactPreparer({ dataRoot: root }),
          bundleStore: bundles.store,
          acquireProfile,
          executeLive
        })
        const instance = localInstance()
        const reply = await wrap(() =>
          manager.upgrade(instance, NAME, '1.2.0', { registry: 'npmjs' })
        )
        expect(reply).toMatchObject({ ok: false, code: 'io-error' })
        if (reply.ok) throw new Error('Expected artifact preparation to fail')
        expect(reply.message).toContain(resource)
        expect(reply.message).not.toContain('sensitive upstream')
        expect((await manager.operations(instance))[0]).toMatchObject({
          phase: 'error',
          error: reply.message
        })
        expect(acquireProfile).not.toHaveBeenCalled()
        expect(executeLive).not.toHaveBeenCalled()
        expect(fixture.lease).not.toHaveBeenCalled()
        expect(fixture.managed).not.toHaveBeenCalled()
        expect(writes(fixture.run)).toEqual([])
        expect(bundles.calls).toEqual([])
        expect((await manager.list(instance)).find((item) => item.name === NAME)?.version).toBe(
          '1.1.0'
        )
      } finally {
        fetchMock.mockRestore()
      }
    } finally {
      await removePreparationTestRoot(root)
    }
  })

  it.each([
    { name: 'other-plugin' },
    { version: '9.9.9' },
    { dsh: { client: true } },
    { dsh: { bundle: { patch: ' ' } } }
  ])('精确查询伪造字段 %j 被拒绝，保留旧包', async (spoof) => {
    const fixture = setup((args) =>
      args.includes('view')
        ? JSON.stringify({ ...JSON.parse(fakeMetadata(args)), ...spoof })
        : okResult()
    )
    const manager = createPluginManager(fixture.options)
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      /包名、版本或 bundle/
    )
    expect(fixture.prepare).not.toHaveBeenCalled()
    expect(fixture.lease).not.toHaveBeenCalled()
    expect(fixture.managed).not.toHaveBeenCalled()
    expect((await manager.list(localInstance())).find((item) => item.name === NAME)?.version).toBe(
      '1.1.0'
    )
  })

  it('缺少 managed operations 在准备区拒绝，不回退到普通 CLI 写操作', async () => {
    const fixture = setup()
    const probe = vi.fn(async () => false)
    const manager = createPluginManager({ ...fixture.options, supportsManagedProbe: probe })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      /缺少安全包操作接口/
    )
    expect(probe).toHaveBeenCalledOnce()
    expect(fixture.prepare).not.toHaveBeenCalled()
    expect(fixture.lease).not.toHaveBeenCalled()
    expect(writes(fixture.run)).toEqual([])
    expect(fixture.managed).not.toHaveBeenCalled()
  })

  it('未注入运行态租约时 fail closed，缓存完成也不能安装或卸载', async () => {
    const fixture = setup()
    const withoutLease = { ...fixture.options }
    delete withoutLease.prepareRuntime
    const manager = createPluginManager(withoutLease)
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      /无法确认实例的运行状态/
    )
    expect(fixture.managed.mock.calls.map(([, args]) => args[0])).toEqual([
      'store',
      'store',
      'store'
    ])
    expect(writes(fixture.run)).toEqual([])
    expect(fixture.dispose).toHaveBeenCalledOnce()
    expect((await manager.list(localInstance())).find((item) => item.name === NAME)?.version).toBe(
      '1.1.0'
    )
  })

  it('旧来源 npmmirror、新来源 npmjs：恢复和旧缓存始终使用原来源，失败仍禁用', async () => {
    const fixture = setup(
      (args) => {
        if (args.includes('view')) return fakeMetadata(args)
        if (args.includes('add') && !args.includes('store') && args.includes(TARGET))
          return { code: 1, stdout: '', stderr: 'target failed' }
        return okResult()
      },
      LIST_JSON.replaceAll('registry.npmjs.org', 'registry.npmmirror.com')
    )
    const bundles = fakeBundles({ bundles: ['base'], dependencies: [NAME] })
    const manager = createPluginManager({ ...fixture.options, bundleStore: bundles.store })
    await expect(
      manager.upgrade(localInstance(), NAME, '1.2.0', { registry: 'npmjs' })
    ).rejects.toThrow(/已恢复旧版本 1\.1\.0及原启用态/)
    const calls = fixture.managed.mock.calls
    expect(calls.map(([, args, , registry]) => [args[0], registry])).toEqual([
      ['store', 'npmjs'],
      ['store', 'npmjs'],
      ['store', 'npmmirror'],
      ['remove', 'npmmirror'],
      ['add', 'npmjs'],
      ['add', 'npmmirror']
    ])
    for (const call of calls.filter(([, args]) => args[0] === 'add')) {
      expect(call[1]).toContain('--save-exact')
      expect(call[4]?.expected?.name).toBe(NAME)
    }
    expect(calls.at(-1)?.[4]?.expected).toEqual({ name: NAME, version: '1.1.0' })
    expect(bundles.calls.every((call) => call.enabled === false)).toBe(true)
    expect(bundles.current.bundles).toEqual(['base'])
    expect((await manager.list(localInstance())).find((item) => item.name === NAME)).toMatchObject({
      version: '1.1.0',
      enabled: false
    })
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(fixture.dispose).toHaveBeenCalledOnce()
  })

  it('实际装到错误版本时拒绝启用，再验证恢复的原版本和原加载顺序', async () => {
    const fixture = setup()
    const bundles = fakeBundles({ bundles: ['before', NAME, 'after'], dependencies: [NAME] })
    const manager = createPluginManager({
      ...fixture.options,
      bundleStore: bundles.store,
      readManifest: (dir) => {
        const manifest = fixture.run.readManifest(dir)
        return manifest?.name === NAME && manifest.version === '1.2.0'
          ? { ...manifest, version: '1.2.1' }
          : manifest
      }
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      /已恢复旧版本 1\.1\.0.*实际安装结果不是/
    )
    expect(
      writes(fixture.run).map((args) =>
        args.includes('remove') ? 'remove' : args[args.indexOf('add') + 1]
      )
    ).toEqual(['remove', TARGET, `${NAME}@1.1.0`])
    expect(bundles.calls).toEqual([
      { name: NAME, enabled: false, insertAt: 1 },
      { name: NAME, enabled: false, insertAt: 1 },
      { name: NAME, enabled: true, insertAt: 1 }
    ])
    expect(bundles.current.bundles).toEqual(['before', NAME, 'after'])
    expect((await manager.list(localInstance())).find((item) => item.name === NAME)?.version).toBe(
      '1.1.0'
    )
    expect((await manager.operations(localInstance()))[0]).toMatchObject({
      phase: 'error',
      canCancel: false,
      result: null,
      error: expect.stringContaining('已恢复旧版本')
    })
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('恢复命令成功但实际旧版本验证失败，明确报告恢复失败并保持禁用', async () => {
    const fixture = setup((args) => {
      if (args.includes('view')) return fakeMetadata(args)
      if (args.includes('add') && !args.includes('store') && args.includes(TARGET))
        return { code: 1, stdout: '', stderr: 'target failed' }
      return okResult()
    })
    let removed = false
    const original = fixture.managed.getMockImplementation()
    if (!original) throw new Error('缺少 managed fixture')
    fixture.managed.mockImplementation(async (...args) => {
      const result = await original(...args)
      if (args[1][0] === 'remove') removed = true
      return result
    })
    const bundles = fakeBundles({ bundles: [NAME], dependencies: [NAME] })
    const manager = createPluginManager({
      ...fixture.options,
      bundleStore: bundles.store,
      readManifest: (dir) => {
        const manifest = fixture.run.readManifest(dir)
        return removed && manifest?.name === NAME ? { ...manifest, version: '0.0.0' } : manifest
      }
    })
    await expect(manager.upgrade(localInstance(), NAME, '1.2.0')).rejects.toThrow(
      /更新失败且恢复失败.*target failed.*实际安装结果不是/
    )
    expect(bundles.current.bundles).toEqual([])
    expect(bundles.calls.every((call) => !call.enabled)).toBe(true)
    expect(fixture.managed.mock.calls.at(-1)?.[4]?.expected).toEqual({
      name: NAME,
      version: '1.1.0'
    })
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(fixture.dispose).toHaveBeenCalledOnce()
  })

  it.each(['check', 'listVersions', 'upgrade', 'install'] as const)(
    '锁定后的 %s 零新增网络和包准备',
    async (action) => {
      const fixture = setup()
      const manager = createPluginManager(fixture.options)
      const instance = localInstance()
      await manager.setVersionLocked(instance, NAME, true)
      fixture.run.mockClear()
      const task =
        action === 'install'
          ? manager.install(instance, TARGET)
          : action === 'upgrade'
            ? manager.upgrade(instance, NAME, '1.2.0')
            : manager[action](instance, NAME)
      await expect(task).rejects.toThrow(/锁定/)
      expect(fixture.run).not.toHaveBeenCalled()
      expect(fixture.managed).not.toHaveBeenCalled()
      expect(fixture.prepare).not.toHaveBeenCalled()
      expect(fixture.lease).not.toHaveBeenCalled()
    }
  )

  it('共享 profile 的不同实例、不同 manager 不得并发写入', async () => {
    const first = setup()
    const second = setup()
    const entered = deferred<void>()
    const gate = deferred<void>()
    first.prepare.mockImplementation(async () => {
      entered.resolve()
      await gate.promise
      return first.artifact
    })
    const shared = { homeDir: () => '/test-home/shared-profile' }
    const manager = createPluginManager({ ...first.options, ...shared })
    const another = createPluginManager({ ...second.options, ...shared })
    const instance = localInstance({ id: 'shared-first', useDefaultSpace: true, profile: 'shared' })
    const otherInstance = localInstance({
      id: 'shared-second',
      useDefaultSpace: true,
      profile: 'shared'
    })
    const task = manager.upgrade(instance, NAME, '1.2.0')
    await entered.promise
    try {
      await expect(another.upgrade(otherInstance, NAME, '1.2.0')).rejects.toThrow(
        /profile 正在进行插件操作/
      )
      expect(second.run).not.toHaveBeenCalled()
      expect(second.managed).not.toHaveBeenCalled()
      expect(second.lease).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
    }
    expect((await task).application).toBe('restart-required')
    expect(first.release).toHaveBeenCalledOnce()
  })

  it('取消准备必须等资源工作 settle 后才返回、释放 profile 写锁', async () => {
    const fixture = setup()
    const entered = deferred<void>()
    const gate = deferred<void>()
    let signal: AbortSignal | undefined
    const manager = createPluginManager({
      ...fixture.options,
      artifactPreparer: {
        prepare: async (input) => {
          signal = input.signal
          entered.resolve()
          await gate.promise
          return fixture.artifact
        }
      }
    })
    const instance = localInstance({ id: 'cancel-preparing' })
    const work = manager.upgrade(instance, NAME, '1.2.0')
    const outcome = work.then(
      () => null,
      (error) => error as Error
    )
    await entered.promise
    const receipt = (await manager.operations(instance))[0]
    if (!receipt) throw new Error('准备阶段必须有操作回执')
    expect(receipt).toMatchObject({ phase: 'preparing', canCancel: true })
    let settled = false
    const cancel = manager.cancelOperation(instance, receipt.operationId).then((result) => {
      settled = true
      return result
    })
    await Promise.resolve()
    try {
      expect(signal?.aborted).toBe(true)
      expect(settled).toBe(false)
      expect(fixture.lease).not.toHaveBeenCalled()
      expect(writes(fixture.run)).toEqual([])
      await expect(manager.upgrade(instance, NAME, '1.2.0')).rejects.toThrow(
        /profile 正在进行插件操作/
      )
    } finally {
      gate.resolve()
    }
    expect((await outcome)?.message).toMatch(/取消/)
    expect(await cancel).toEqual({ cancelled: true })
    expect((await manager.operations(instance))[0]).toMatchObject({
      phase: 'cancelled',
      canCancel: false,
      result: null
    })
    expect(fixture.lease).not.toHaveBeenCalled()
    expect(fixture.dispose).toHaveBeenCalledOnce()
    expect(writes(fixture.run)).toEqual([])
    expect((await manager.list(instance)).find((item) => item.name === NAME)?.version).toBe('1.1.0')
  })

  it('离线切换关闭取消窗口，但不授予停止运行实例的许可', async () => {
    const fixture = setup()
    const manager = createPluginManager(fixture.options)
    const instance = localInstance({ id: 'cancel-closed' })
    fixture.lease.mockImplementation(async (target, allowStop) => {
      expect(target).toEqual(instance)
      expect(allowStop).toBe(false)
      const receipt = (await manager.operations(instance))[0]
      if (!receipt) throw new Error('切换前必须有操作回执')
      expect(receipt.canCancel).toBe(false)
      expect(await manager.cancelOperation(instance, receipt.operationId)).toEqual({
        cancelled: false
      })
      expect((await manager.operations(instance))[0]?.phase).toBe('preparing')
      expect(writes(fixture.run)).toEqual([])
      return fixture.release
    })
    expect((await manager.upgrade(instance, NAME, '1.2.0')).application).toBe('restart-required')
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('同一 operationId 不得把更换 registry 的新确认当作原结果重放', async () => {
    const fixture = setup()
    const manager = createPluginManager(fixture.options)
    const instance = localInstance({ id: 'registry-operation-binding' })
    await manager.upgrade(instance, NAME, '1.2.0', {
      registry: 'npmmirror',
      operationId: 'registry-bound-operation'
    })
    const calls = fixture.run.mock.calls.length
    await expect(
      manager.upgrade(instance, NAME, '1.2.0', {
        registry: 'npmjs',
        operationId: 'registry-bound-operation'
      })
    ).rejects.toThrow(/同一操作标识|不同的插件目标|安装计划|同一操作标记/)
    expect(fixture.run.mock.calls).toHaveLength(calls)
    expect(fixture.lease).toHaveBeenCalledOnce()
  })

  it('同一 operationId 不得把不同非 npm 来源 spec 当作原安装结果重放', async () => {
    const fixture = setup()
    const manager = createPluginManager(fixture.options)
    const instance = localInstance({ id: 'source-operation-binding' })
    await manager.install(instance, 'github:owner/first', { operationId: 'source-bound-operation' })
    const calls = fixture.run.mock.calls.length
    await expect(
      manager.install(instance, 'github:owner/second', { operationId: 'source-bound-operation' })
    ).rejects.toThrow(/同一操作标识|不同的插件目标|安装计划|同一操作标记/)
    expect(fixture.run.mock.calls).toHaveLength(calls)
    expect(fixture.lease).toHaveBeenCalledOnce()
  })

  it.each([
    { enable: undefined, enabled: false },
    { enable: false, enabled: false },
    { enable: true, enabled: true }
  ])('替换已禁用插件 enable=$enable：最终启用态为 $enabled', async ({ enable, enabled }) => {
    const fixture = setup()
    const bundles = fakeBundles({ bundles: ['base'], dependencies: [NAME] })
    const manager = createPluginManager({ ...fixture.options, bundleStore: bundles.store })
    const options = enable === undefined ? {} : { enable }
    await manager.install(localInstance(), TARGET, options)
    expect(bundles.calls.at(-1)?.enabled).toBe(enabled)
    expect(bundles.current.bundles.includes(NAME)).toBe(enabled)
    expect((await manager.list(localInstance())).find((item) => item.name === NAME)).toMatchObject({
      version: '1.2.0',
      enabled
    })
  })
})
