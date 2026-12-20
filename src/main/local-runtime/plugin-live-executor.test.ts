import { describe, expect, it, vi } from 'vitest'
import type { PluginInfo, PluginOperationPhase } from '@shared/contracts'
import {
  createLivePluginAuxiliaryExecutor,
  createLivePluginExecutor,
  type LivePluginUpdateRequest
} from './plugin-live-executor'
import {
  LivePluginRpcError,
  type LivePluginClient,
  type LivePluginMethod
} from './plugin-live-client'
import type { PluginOperationControl } from './plugin-operations'

const NAME = 'example-plugin'
const previous: PluginInfo = {
  name: NAME,
  version: '1.0.0',
  title: null,
  description: null,
  author: null,
  license: null,
  npmUrl: null,
  githubUrl: null,
  installDir: null,
  iconDataUri: null,
  dependencies: [],
  dshPeer: null,
  nodeEngine: null,
  hasHostSide: true,
  hasClientSide: true,
  installSource: 'npm',
  updateCheckable: true,
  enabled: false,
  publishedAt: null
}
const change = (application: string = 'applied', extra: Record<string, unknown> = {}) => ({
  changed: true,
  application,
  stage: 'install',
  target: `${NAME}@2.0.0`,
  bundle: NAME,
  ...extra
})

function setup(
  overrides: Partial<LivePluginUpdateRequest> = {},
  assertPnpmProfile?: (profileDir: string, entry: string) => Promise<void>
) {
  const request: LivePluginUpdateRequest = {
    lease: {
      mode: 'live',
      profileDir: '/isolated-test/profile',
      accessUrl: 'http://127.0.0.1:12345/',
      port: 12345,
      version: '0.2.3-alpha.3',
      assertCurrent: vi.fn(async () => undefined),
      release: vi.fn()
    },
    name: NAME,
    entry: '/isolated-test/dsh/bin.js',
    version: '2.0.0',
    registry: 'npmjs',
    oldRegistry: 'npmmirror',
    previous,
    enable: false,
    incompatible: false,
    hasHostSide: true,
    ...overrides
  }
  let row = request.previous
    ? {
        name: NAME,
        version: request.previous.version,
        installed: true,
        enabled: request.previous.enabled !== false
      }
    : null
  const call = vi.fn(
    async (method: LivePluginMethod, args: Record<string, unknown>): Promise<unknown> => {
      if (method === 'listBundles') return row ? [{ ...row }] : []
      if (method === 'updateBundle') {
        const from = row?.version ?? ''
        row = {
          name: NAME,
          version: args.version as string,
          installed: true,
          enabled: row?.enabled ?? true
        }
        return { from, to: args.version, step: 'install', result: change() }
      }
      if (method === 'installBundle') {
        const options = args.options as { enabled: boolean; expected?: { version: string } }
        row = {
          name: NAME,
          version: options.expected?.version ?? '2.0.0',
          installed: true,
          enabled: options.enabled
        }
        return change()
      }
      if (method === 'removeBundle') {
        row = null
        return change('applied', { stage: 'remove', target: NAME })
      }
      if (method === 'setBundleEnabled' && row) row.enabled = args.enabled as boolean
      return change('applied', { stage: 'enable', target: NAME })
    }
  )
  const client: LivePluginClient = { connect: vi.fn(async () => undefined), call, close: vi.fn() }
  const settle = vi.fn()
  const unknown = vi.fn()
  const beginMutation = vi.fn(() => ({ settle, unknown }))
  const controller = new AbortController()
  const phases: PluginOperationPhase[] = []
  const control: PluginOperationControl = {
    signal: controller.signal,
    checkCancelled: () => controller.signal.throwIfAborted(),
    closeCancellation: vi.fn(async () => controller.signal.throwIfAborted()),
    setPhase: vi.fn(async (phase) => {
      phases.push(phase)
    })
  }
  const execute = createLivePluginExecutor({
    createClient: () => client,
    beginMutation,
    assertPnpmProfile
  })
  const executeAuxiliary = createLivePluginAuxiliaryExecutor({
    createClient: () => client,
    beginMutation,
    assertPnpmProfile
  })
  return {
    request,
    call,
    client,
    settle,
    unknown,
    beginMutation,
    controller,
    phases,
    control,
    execute,
    executeAuxiliary
  }
}

describe('official live plugin lifecycle', () => {
  it.each(['update', 'install', 'source-install', 'remove'] as const)(
    'rejects incompatible %s profiles after validating the lease and before any RPC or marker',
    async (kind) => {
      const assertPnpmProfile = vi.fn(async () => {
        throw new Error('legacy profile')
      })
      const fixture = setup(
        kind === 'install' || kind === 'source-install' ? { previous: null } : {},
        assertPnpmProfile
      )
      const result =
        kind === 'update' || kind === 'install'
          ? fixture.execute(fixture.request, fixture.control)
          : fixture.executeAuxiliary(
              kind === 'remove'
                ? {
                    kind,
                    lease: fixture.request.lease,
                    entry: fixture.request.entry,
                    name: NAME,
                    hasHostSide: true
                  }
                : {
                    kind,
                    lease: fixture.request.lease,
                    entry: fixture.request.entry,
                    spec: 'file:/fixture/example',
                    registry: 'npmjs'
                  },
              fixture.control
            )
      await expect(result).rejects.toThrow('legacy profile')
      expect(assertPnpmProfile).toHaveBeenCalledWith(
        fixture.request.lease.profileDir,
        fixture.request.entry
      )
      expect(
        vi.mocked(fixture.request.lease.assertCurrent).mock.invocationCallOrder[0]
      ).toBeLessThan(assertPnpmProfile.mock.invocationCallOrder[0]!)
      expect(fixture.beginMutation).not.toHaveBeenCalled()
      expect(fixture.client.connect).not.toHaveBeenCalled()
      expect(fixture.call).not.toHaveBeenCalled()
    }
  )

  it('fails closed when Native profile admission has no trusted DSH entry', async () => {
    const assertPnpmProfile = vi.fn(async () => undefined)
    const fixture = setup({ entry: undefined }, assertPnpmProfile)
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(assertPnpmProfile).not.toHaveBeenCalled()
    expect(fixture.client.connect).not.toHaveBeenCalled()
    expect(fixture.beginMutation).not.toHaveBeenCalled()
  })

  it('rereads before the mutation marker and does not dispatch after preparation changes layout', async () => {
    const assertPnpmProfile = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('layout changed'))
    const fixture = setup({}, assertPnpmProfile)
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow(
      'layout changed'
    )
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual(['listBundles'])
    expect(fixture.beginMutation).not.toHaveBeenCalled()
    expect(fixture.settle).not.toHaveBeenCalled()
    expect(fixture.unknown).not.toHaveBeenCalled()
  })

  it('checks immediately before the native mutation RPC, but not for later enable selection', async () => {
    const assertPnpmProfile = vi.fn(async () => undefined)
    const fixture = setup({ previous: null, enable: true }, assertPnpmProfile)
    await fixture.executeAuxiliary(
      {
        kind: 'source-install',
        lease: fixture.request.lease,
        entry: fixture.request.entry,
        spec: 'file:/fixture/example',
        registry: 'npmjs',
        enable: true,
        expected: { name: NAME, version: '2.0.0' }
      },
      fixture.control
    )
    expect(assertPnpmProfile).toHaveBeenCalledTimes(3)
    const installation = fixture.call.mock.calls.findIndex(([method]) => method === 'installBundle')
    expect(assertPnpmProfile.mock.invocationCallOrder[2]).toBeLessThan(
      fixture.call.mock.invocationCallOrder[installation]!
    )
    expect(fixture.call).toHaveBeenCalledWith('setBundleEnabled', { name: NAME, enabled: true })
  })

  it('guard rejection immediately before update RPC settles its marker without restore or retry', async () => {
    const assertPnpmProfile = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('layout changed'))
    const fixture = setup({}, assertPnpmProfile)
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow(
      'layout changed'
    )
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual(['listBundles'])
    expect(fixture.beginMutation).toHaveBeenCalledOnce()
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
  })

  it('updates through updateBundle, preserves disabled state and never invokes instance stopping', async () => {
    const fixture = setup()
    const result = await fixture.execute(fixture.request, fixture.control)
    expect(result).toEqual({ hasHostSide: true, application: 'applied' })
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual([
      'listBundles',
      'updateBundle',
      'listBundles'
    ])
    expect(fixture.call).toHaveBeenCalledWith('updateBundle', {
      name: NAME,
      version: '2.0.0',
      options: { registry: 'https://registry.npmjs.org', requestId: expect.any(String) }
    })
    expect(fixture.phases).not.toContain('stopping')
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
    expect(fixture.client.close).toHaveBeenCalledOnce()
  })

  it('new installation sends explicit disabled selection, exact expected identity and no script approvals', async () => {
    const fixture = setup({ previous: null })
    await fixture.execute(fixture.request, fixture.control)
    expect(fixture.call).toHaveBeenCalledWith('installBundle', {
      spec: `${NAME}@2.0.0`,
      options: {
        registry: 'https://registry.npmjs.org',
        enabled: false,
        saveExact: true,
        requestId: expect.any(String),
        expected: { name: NAME, version: '2.0.0' }
      }
    })
    expect(
      fixture.call.mock.calls.some(([, args]) => JSON.stringify(args).includes('approvedBuilds'))
    ).toBe(false)
  })

  it.each(['restart-required', 'overridden'] as const)(
    'returns the official %s outcome rather than assuming activation',
    async (application) => {
      const fixture = setup()
      const original = fixture.call.getMockImplementation()!
      fixture.call.mockImplementation(async (method, args) => {
        const value = await original(method, args)
        return method === 'updateBundle'
          ? { ...(value as object), result: change(application) }
          : value
      })
      expect((await fixture.execute(fixture.request, fixture.control)).application).toBe(
        application
      )
      expect(fixture.phases).not.toContain('stopping')
    }
  )

  it('grants only the confirmed exact compatibility exemption before the update', async () => {
    const fixture = setup({ incompatible: true })
    await fixture.execute(fixture.request, fixture.control)
    expect(fixture.call).toHaveBeenCalledWith('setVersionExemption', {
      packageVersion: `${NAME}@2.0.0`,
      runtimeVersion: '0.2.3-alpha.3',
      enabled: true,
      acceptRisk: true
    })
    expect(
      fixture.call.mock.calls.map(([method]) => method).indexOf('setVersionExemption')
    ).toBeLessThan(fixture.call.mock.calls.map(([method]) => method).indexOf('updateBundle'))
  })

  it('reports official failure and restoration without performing another rollback', async () => {
    const fixture = setup()
    const original = fixture.call.getMockImplementation()!
    fixture.call.mockImplementation(async (method, args) =>
      method === 'updateBundle'
        ? {
            from: '1.0.0',
            to: '2.0.0',
            step: 'install',
            result: change('failed', {
              error: { code: 'operation-error', diagnostic: 'build failed' }
            }),
            restore: change()
          }
        : original(method, args)
    )
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow(
      /build failed.*恢复/
    )
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual([
      'listBundles',
      'updateBundle'
    ])
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
  })

  it('reports a check-step refusal instead of treating its empty from as unknown', async () => {
    const fixture = setup()
    const original = fixture.call.getMockImplementation()!
    fixture.call.mockImplementation(async (method, args) =>
      method === 'updateBundle'
        ? {
            from: '',
            to: '2.0.0',
            step: 'check',
            result: change('failed', {
              changed: false,
              error: {
                code: 'invalid-spec',
                diagnostic: 'demo-plugin is installed neither from a registry nor from a Git commit'
              }
            })
          }
        : original(method, args)
    )
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow(
      /installed neither from a registry/
    )
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual([
      'listBundles',
      'updateBundle'
    ])
    expect(fixture.client.close).toHaveBeenCalledOnce()
  })

  it.each(['transport', 'domain', 'installed-version'])(
    '%s uncertainty is quarantined and not retried or redirected to another mutation',
    async (failure) => {
      const fixture = setup()
      const original = fixture.call.getMockImplementation()!
      fixture.call.mockImplementation(async (method, args) => {
        if (method === 'updateBundle' && failure === 'transport')
          throw new LivePluginRpcError('unknown', 'timeout')
        if (method === 'updateBundle' && failure === 'domain') return { result: {} }
        if (method === 'updateBundle' && failure === 'installed-version')
          return { from: '1.0.0', to: '2.0.0', step: 'install', result: change() }
        return original(method, args)
      })
      await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow(/结果待确认/)
      expect(fixture.unknown).toHaveBeenCalledOnce()
      expect(fixture.settle).not.toHaveBeenCalled()
      expect(fixture.call.mock.calls.filter(([method]) => method === 'updateBundle')).toHaveLength(
        1
      )
      expect(
        fixture.call.mock.calls.some(([method]) =>
          ['installBundle', 'removeBundle'].includes(method)
        )
      ).toBe(false)
      expect(fixture.client.close).toHaveBeenCalledOnce()
    }
  )

  const invalidRefusalReceipts: [string, unknown][] = [
    [
      'install-step-empty-from',
      {
        from: '',
        to: '2.0.0',
        step: 'install',
        result: change('failed', {
          changed: false,
          error: { code: 'operation-error', diagnostic: 'install failed' }
        })
      }
    ],
    [
      'check-step-version-mismatch',
      {
        from: '0.0.1',
        to: '2.0.0',
        step: 'check',
        result: change('failed', {
          changed: false,
          error: { code: 'invalid-spec', diagnostic: 'stale refusal' }
        })
      }
    ],
    [
      'check-step-changed',
      {
        from: '',
        to: '2.0.0',
        step: 'check',
        result: change('failed', {
          changed: true,
          error: { code: 'invalid-spec', diagnostic: 'contradictory refusal' }
        })
      }
    ],
    [
      'check-step-restored',
      {
        from: '',
        to: '2.0.0',
        step: 'check',
        result: change('failed', {
          changed: false,
          error: { code: 'invalid-spec', diagnostic: 'restored refusal' }
        }),
        restore: change()
      }
    ],
    [
      'check-step-cancelled',
      {
        from: '',
        to: '2.0.0',
        step: 'check',
        result: change('cancelled', {
          changed: false,
          error: { code: 'invalid-spec', diagnostic: 'cancelled refusal' }
        })
      }
    ],
    [
      'check-step-applied',
      {
        from: '',
        to: '2.0.0',
        step: 'check',
        result: change('applied', { changed: false })
      }
    ],
    [
      'check-step-to-mismatch',
      {
        from: '',
        to: '1.5.0',
        step: 'check',
        result: change('failed', {
          changed: false,
          error: { code: 'invalid-spec', diagnostic: 'wrong target' }
        })
      }
    ]
  ]

  it.each(invalidRefusalReceipts)(
    '%s receipt is quarantined instead of treated as a check-step refusal',
    async (_name, reply) => {
      const fixture = setup()
      const original = fixture.call.getMockImplementation()!
      fixture.call.mockImplementation(async (method, args) =>
        method === 'updateBundle' ? reply : original(method, args)
      )
      await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow(/结果待确认/)
      expect(fixture.unknown).toHaveBeenCalledOnce()
      expect(fixture.settle).not.toHaveBeenCalled()
      expect(fixture.call.mock.calls.filter(([method]) => method === 'updateBundle')).toHaveLength(
        1
      )
      expect(
        fixture.call.mock.calls.some(([method]) =>
          ['installBundle', 'removeBundle'].includes(method)
        )
      ).toBe(false)
      expect(fixture.client.close).toHaveBeenCalledOnce()
    }
  )

  it('authentication failure never acquires a mutation marker or performs a mutation', async () => {
    const fixture = setup()
    vi.mocked(fixture.client.connect).mockRejectedValue(
      new LivePluginRpcError('rejected', 'http-rejected')
    )
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow()
    expect(fixture.beginMutation).not.toHaveBeenCalled()
    expect(fixture.call).not.toHaveBeenCalled()
    expect(fixture.client.close).toHaveBeenCalledOnce()
  })

  it('a failed refresh after a complete official update is a warning, not a retried or unknown write', async () => {
    const fixture = setup()
    const original = fixture.call.getMockImplementation()!
    let reads = 0
    fixture.call.mockImplementation(async (method, args) => {
      if (method === 'listBundles' && ++reads > 1)
        throw new LivePluginRpcError('rejected', 'http-failed')
      return original(method, args)
    })
    await expect(fixture.execute(fixture.request, fixture.control)).resolves.toMatchObject({
      application: 'applied',
      refreshWarning: expect.stringContaining('完成回执已收到')
    })
    expect(fixture.call.mock.calls.filter(([method]) => method === 'updateBundle')).toHaveLength(1)
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
  })

  it('a source refresh failure does not proceed with an unconfirmed enable selection or freeze a settled writer', async () => {
    const fixture = setup({ previous: null })
    const original = fixture.call.getMockImplementation()!
    let reads = 0
    fixture.call.mockImplementation(async (method, args) => {
      if (method === 'listBundles' && ++reads > 1)
        throw new LivePluginRpcError('rejected', 'http-failed')
      return original(method, args)
    })
    await expect(
      fixture.executeAuxiliary(
        {
          kind: 'source-install',
          lease: fixture.request.lease,
          spec: 'file:/fixture/example',
          registry: 'npmjs',
          enable: true
        },
        fixture.control
      )
    ).rejects.toThrow(/已完成包操作.*未继续修改启用选择/)
    expect(fixture.call.mock.calls.some(([method]) => method === 'setBundleEnabled')).toBe(false)
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
  })

  it('a new source whose disabled installation was not honored is not silently accepted', async () => {
    const fixture = setup({ previous: null })
    const original = fixture.call.getMockImplementation()!
    fixture.call.mockImplementation(async (method, args) =>
      original(
        method,
        method === 'installBundle'
          ? { ...args, options: { ...(args.options as object), enabled: true } }
          : args
      )
    )
    await expect(
      fixture.executeAuxiliary(
        {
          kind: 'source-install',
          lease: fixture.request.lease,
          spec: 'file:/fixture/example',
          registry: 'npmjs',
          enable: true
        },
        fixture.control
      )
    ).rejects.toThrow(/结果待确认/)
    expect(fixture.call.mock.calls.some(([method]) => method === 'setBundleEnabled')).toBe(false)
    expect(fixture.unknown).toHaveBeenCalledOnce()
    expect(fixture.settle).not.toHaveBeenCalled()
  })

  it('preparation cancellation does not dispatch an installation or update', async () => {
    const fixture = setup()
    fixture.controller.abort()
    await expect(fixture.execute(fixture.request, fixture.control)).rejects.toThrow()
    expect(fixture.beginMutation).not.toHaveBeenCalled()
    expect(fixture.call).not.toHaveBeenCalled()
  })

  it('source installation starts disabled until the verified bundle is explicitly enabled', async () => {
    const fixture = setup({ previous: null })
    const result = await fixture.executeAuxiliary(
      {
        kind: 'source-install',
        lease: fixture.request.lease,
        spec: 'file:/fixture/example',
        registry: 'npmjs',
        enable: true,
        expected: { name: NAME, version: '2.0.0' }
      },
      fixture.control
    )
    expect(result.application).toBe('applied')
    expect(fixture.call).toHaveBeenCalledWith('installBundle', {
      spec: 'file:/fixture/example',
      options: {
        registry: 'https://registry.npmjs.org',
        enabled: false,
        saveExact: true,
        requestId: expect.any(String),
        expected: { name: NAME, version: '2.0.0' }
      }
    })
    expect(fixture.call).toHaveBeenCalledWith('setBundleEnabled', { name: NAME, enabled: true })
    expect(fixture.phases).not.toContain('stopping')
    expect(fixture.settle).toHaveBeenCalledOnce()
  })

  it('disabled source installation does not activate or stop any instance', async () => {
    const fixture = setup({ previous: null })
    await fixture.executeAuxiliary(
      {
        kind: 'source-install',
        lease: fixture.request.lease,
        spec: 'github:owner/plugin',
        registry: 'npmjs',
        enable: false
      },
      fixture.control
    )
    expect(fixture.call.mock.calls.some(([method]) => method === 'setBundleEnabled')).toBe(false)
    expect(fixture.phases).not.toContain('stopping')
  })

  it('uninstallation uses official removeBundle and verifies absence without stopping the instance', async () => {
    const fixture = setup()
    expect(
      await fixture.executeAuxiliary(
        {
          kind: 'remove',
          lease: fixture.request.lease,
          name: NAME,
          hasHostSide: true
        },
        fixture.control
      )
    ).toEqual({ hasHostSide: true, application: 'applied' })
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual([
      'listBundles',
      'removeBundle',
      'listBundles'
    ])
    expect(fixture.phases).not.toContain('stopping')
  })

  it('official source refusal does not trigger an implicit uninstall or stop fallback', async () => {
    const fixture = setup()
    const original = fixture.call.getMockImplementation()!
    fixture.call.mockImplementation(async (method, args) =>
      method === 'installBundle'
        ? change('failed', { error: { code: 'already-installed' } })
        : original(method, args)
    )
    await expect(
      fixture.executeAuxiliary(
        {
          kind: 'source-install',
          lease: fixture.request.lease,
          spec: 'file:/fixture/example',
          registry: 'npmjs'
        },
        fixture.control
      )
    ).rejects.toThrow('already-installed')
    expect(fixture.call.mock.calls.map(([method]) => method)).toEqual([
      'listBundles',
      'installBundle'
    ])
    expect(fixture.settle).toHaveBeenCalledOnce()
    expect(fixture.unknown).not.toHaveBeenCalled()
  })
})
