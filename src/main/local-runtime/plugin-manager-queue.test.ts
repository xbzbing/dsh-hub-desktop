import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createPluginManager } from './plugin-manager'
import type { PluginManagerOptions } from './plugin-manager'
import { disabledSecurityReport } from './plugin-security'
import { baseOptions, fakeBundles, fakeRun, localInstance } from './plugin-manager.testkit'
import type { LocalInstance } from '@shared/contracts'
import type { CommandRunner } from './exec-file'

const names = ['alpha-plugin', 'beta-plugin', 'gamma-plugin']
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function setup(
  extra: Partial<PluginManagerOptions> = {},
  instanceOverrides: Partial<LocalInstance> = {}
) {
  const list = JSON.stringify([
    {
      dependencies: Object.fromEntries(
        names.map((name) => [
          name,
          {
            from: name,
            version: '1.1.0',
            path: `/node_modules/${name}`,
            resolved: `https://registry.npmjs.org/${name}/-/${name}-1.1.0.tgz`
          }
        ])
      )
    }
  ])
  const run = fakeRun(undefined, list)
  const base = baseOptions(run)
  const risk = new Set<string>()
  const check = vi.fn(async (input: { spec: string; registry: 'npmjs' | 'npmmirror' }) => {
    const report = disabledSecurityReport(input.spec)
    return {
      ...report,
      verdict: risk.has(input.spec.split('@')[0] ?? input.spec)
        ? ('warn' as const)
        : ('pass' as const),
      fingerprint: 'sha512-test-artifact',
      essentialComplete: true,
      facts: { ...report.facts, registry: input.registry }
    }
  })
  const bundles = fakeBundles({ bundles: [...names], dependencies: [...names] })
  const managed = vi.fn(base.runManagedPlugin!)
  const prepare = vi.fn(base.artifactPreparer!.prepare)
  const manager = createPluginManager({
    ...base,
    bundleStore: bundles.store,
    runManagedPlugin: managed,
    defaultRegistry: () => 'npmjs',
    securityEnabled: () => true,
    securityChecker: { check },
    artifactPreparer: { prepare },
    ...extra
  })
  const instance = localInstance({ id: randomUUID(), ...instanceOverrides })
  const preview = (name: string) =>
    manager.previewUpgradeQueueApproval(instance, name, '1.2.0', { registry: 'npmjs' })
  const enqueue = async (name: string) => {
    const approval = await preview(name)
    const accepted = await manager.enqueueUpgrade(instance, {
      approvalId: approval.approvalId,
      operationId: randomUUID(),
      securityAcknowledged: false,
      compatibilityAcknowledged: false
    })
    return { approval, accepted }
  }
  const checked = async () => {
    for (const name of names) await manager.check(instance, name)
  }
  return { manager, instance, run, managed, risk, check, prepare, preview, enqueue, checked }
}

describe('confirmed upgrades through the real manager queue', () => {
  it('check A/B/C, A active, then independently preview and enqueue B/C without reading the writing profile', async () => {
    const fixture = setup()
    await fixture.checked()
    const hold = deferred(),
      entered = deferred()
    const original = fixture.managed.getMockImplementation()!
    fixture.managed.mockImplementation(async (...args) => {
      if (args[1][0] === 'store' && args[1].includes('alpha-plugin@1.2.0')) {
        entered.resolve()
        await hold.promise
      }
      return original(...args)
    })
    await fixture.enqueue('alpha-plugin')
    await entered.promise
    const readsBefore = fixture.run.mock.calls.length
    const b = await fixture.enqueue('beta-plugin')
    const c = await fixture.enqueue('gamma-plugin')
    expect(b.approval.previewSource).toBe('cached')
    expect(c.approval.previewSource).toBe('cached')
    expect(b.accepted.phase).toBe('queued')
    expect(c.accepted.phase).toBe('queued')
    expect(fixture.run.mock.calls.length).toBe(readsBefore)
    expect(
      fixture.managed.mock.calls.some(
        ([, args]) => args.includes('beta-plugin@1.2.0') || args.includes('gamma-plugin@1.2.0')
      )
    ).toBe(false)
    hold.resolve()
    await fixture.manager.drainUpgradeQueues()
    const operations = await fixture.manager.operations(fixture.instance)
    expect(operations.map((row) => row.phase)).toEqual(['done', 'done', 'done'])
    expect(
      operations.every((row) => Object.hasOwn(row, 'queuePosition') && row.queuePosition === null)
    ).toBe(true)
    const installs = fixture.managed.mock.calls
      .filter(([, args]) => args[0] === 'add')
      .map(([, args]) => args[1])
    expect(installs).toEqual(names.map((name) => `${name}@1.2.0`))
    for (const name of names)
      expect(fixture.prepare.mock.calls.filter(([input]) => input.name === name)).toHaveLength(4)
  })

  it('changed risk fails B before destructive writes and pauses C', async () => {
    const fixture = setup()
    await fixture.checked()
    const hold = deferred(),
      entered = deferred()
    const original = fixture.managed.getMockImplementation()!
    fixture.managed.mockImplementation(async (...args) => {
      if (args[1][0] === 'store' && args[1].includes('alpha-plugin@1.2.0')) {
        entered.resolve()
        await hold.promise
      }
      return original(...args)
    })
    await fixture.enqueue('alpha-plugin')
    await entered.promise
    await fixture.enqueue('beta-plugin')
    await fixture.enqueue('gamma-plugin')
    fixture.risk.add('beta-plugin')
    hold.resolve()
    await fixture.manager.drainUpgradeQueues()
    const rows = await fixture.manager.operations(fixture.instance)
    expect(rows.find((row) => row.name === 'beta-plugin')).toMatchObject({
      phase: 'error',
      pauseReason: { code: 'confirmation-changed' }
    })
    expect(rows.find((row) => row.name === 'gamma-plugin')).toMatchObject({ phase: 'paused' })
    expect(
      fixture.managed.mock.calls.some(
        ([, args]) =>
          (args[0] === 'add' || args[0] === 'remove') &&
          args.some((arg) => arg.startsWith('beta-plugin'))
      )
    ).toBe(false)
    await fixture.manager.stopUpgradeQueueAdmission()
  })

  it('logs the changed confirmation field without logging report values', async () => {
    const fixture = setup()
    await fixture.checked()
    let phase: 'before' | 'after' = 'before'
    fixture.check.mockImplementation(async (input) => {
      const report = disabledSecurityReport(input.spec)
      return {
        ...report,
        verdict: 'pass' as const,
        fingerprint: 'sha512-test-artifact',
        essentialComplete: true,
        checks: [
          {
            id: 'reputation',
            level: 'pass' as const,
            code: phase === 'before' ? 'reputation.established' : 'reputation.new',
            params: {},
            findingCodes: []
          }
        ],
        facts: { ...report.facts, registry: input.registry }
      }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const approval = await fixture.preview('beta-plugin')
      phase = 'after'
      await fixture.manager.enqueueUpgrade(fixture.instance, {
        approvalId: approval.approvalId,
        operationId: randomUUID(),
        securityAcknowledged: false,
        compatibilityAcknowledged: false
      })
      await fixture.manager.drainUpgradeQueues()
      expect(
        (await fixture.manager.operations(fixture.instance)).find(
          (row) => row.name === 'beta-plugin'
        )
      ).toMatchObject({
        phase: 'error',
        pauseReason: { code: 'confirmation-changed' }
      })
      const diagnostic = warn.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes('升级确认条件变化'))
      expect(diagnostic).toContain('checks.reputation.code')
      expect(diagnostic).not.toContain('reputation.established')
      expect(diagnostic).not.toContain('reputation.new')
    } finally {
      warn.mockRestore()
      await fixture.manager.stopUpgradeQueueAdmission()
    }
  })

  it('new risk after preparation is rejected by the private cutover check before removal', async () => {
    const fixture = setup()
    await fixture.checked()
    const original = fixture.managed.getMockImplementation()!
    fixture.managed.mockImplementation(async (...args) => {
      const result = await original(...args)
      if (args[1][0] === 'store' && args[1].includes('alpha-plugin@1.1.0'))
        fixture.risk.add('alpha-plugin')
      return result
    })
    await fixture.enqueue('alpha-plugin')
    await fixture.manager.drainUpgradeQueues()
    expect((await fixture.manager.operations(fixture.instance))[0]).toMatchObject({
      phase: 'error',
      pauseReason: { code: 'confirmation-changed' }
    })
    expect(
      fixture.managed.mock.calls.some(([, args]) => args[0] === 'remove' || args[0] === 'add')
    ).toBe(false)
  })
  it('a direct A failure pauses cached B/C before any queued worker starts', async () => {
    const fixture = setup()
    await fixture.checked()
    const hold = deferred(),
      entered = deferred()
    const original = fixture.managed.getMockImplementation()!
    fixture.managed.mockImplementation(async (...args) => {
      if (args[1][0] === 'store' && args[1].includes('alpha-plugin@1.2.0')) {
        entered.resolve()
        await hold.promise
        throw new Error('confirmed preparation failed')
      }
      return original(...args)
    })
    const direct = fixture.manager.upgrade(fixture.instance, 'alpha-plugin', '1.2.0', {
      registry: 'npmjs'
    })
    const failed = expect(direct).rejects.toThrow('confirmed preparation failed')
    await entered.promise
    const b = await fixture.enqueue('beta-plugin'),
      c = await fixture.enqueue('gamma-plugin')
    expect(b.accepted.phase).toBe('queued')
    expect(c.accepted.phase).toBe('queued')
    hold.resolve()
    await failed
    await fixture.manager.drainUpgradeQueues()
    const rows = await fixture.manager.operations(fixture.instance)
    expect(rows.filter((row) => row.name !== 'alpha-plugin').map((row) => row.phase)).toEqual([
      'paused',
      'paused'
    ])
    expect(
      fixture.managed.mock.calls.some(
        ([, args]) => args.includes('beta-plugin@1.2.0') || args.includes('gamma-plugin@1.2.0')
      )
    ).toBe(false)
    await fixture.manager.resumeUpgradeQueue(fixture.instance)
    await fixture.manager.drainUpgradeQueues()
    expect(
      (await fixture.manager.operations(fixture.instance))
        .filter((row) => row.name !== 'alpha-plugin')
        .map((row) => row.phase)
    ).toEqual(['done', 'done'])
  })
  it.each(['disabled', 'unavailable'] as const)(
    'with scanning %s, a changed package fingerprint after preparation blocks cutover',
    async (mode) => {
      const run = fakeRun()
      const base = baseOptions(run)
      let changed = false
      const original = base.runManagedPlugin!
      const managed = vi.fn(async (...args: Parameters<typeof original>) => {
        const result = await original(...args)
        if (args[1][0] === 'store' && args[1].includes('@xbzbing/dsh-git-panel@1.1.0'))
          changed = true
        return result
      })
      const manager = createPluginManager({
        ...base,
        defaultRegistry: () => 'npmjs',
        runManagedPlugin: managed,
        securityEnabled: () => mode === 'unavailable',
        securityChecker: {
          check: async (input) => ({
            ...disabledSecurityReport(input.spec),
            verdict: 'unavailable',
            essentialComplete: false
          })
        },
        artifactPreparer: {
          prepare: async () => ({
            path: '/test-artifacts/changing.tgz',
            integrity: changed ? 'sha512-changed' : 'sha512-original',
            dispose: async () => undefined
          })
        }
      })
      const instance = localInstance({ id: randomUUID() })
      await manager.check(instance, '@xbzbing/dsh-git-panel')
      const approval = await manager.previewUpgradeQueueApproval(
        instance,
        '@xbzbing/dsh-git-panel',
        '1.2.0',
        { registry: 'npmjs' }
      )
      expect(approval.report.fingerprint).toBeNull()
      await manager.enqueueUpgrade(instance, {
        approvalId: approval.approvalId,
        operationId: randomUUID(),
        securityAcknowledged: mode === 'unavailable',
        compatibilityAcknowledged: false
      })
      await manager.drainUpgradeQueues()
      expect((await manager.operations(instance))[0]).toMatchObject({
        phase: 'error',
        pauseReason: { code: 'confirmation-changed' }
      })
      expect(managed.mock.calls.some(([, args]) => args[0] === 'remove' || args[0] === 'add')).toBe(
        false
      )
    }
  )
  it('previews fresh instead of failing when the dsh entry version changed after the cached check', async () => {
    const list = JSON.stringify([
      {
        dependencies: Object.fromEntries(
          names.map((name) => [
            name,
            {
              from: name,
              version: '1.1.0',
              path: `/node_modules/${name}`,
              resolved: `https://registry.npmjs.org/${name}/-/${name}-1.1.0.tgz`
            }
          ])
        )
      }
    ])
    const run = fakeRun(undefined, list)
    const base = baseOptions(run)
    let version = '0.1.7-rc.2'
    const installer = {
      ...base.installer!,
      listInstalled: async () => [
        {
          version,
          dir: `/runtimes/dsh-${version}`,
          entry: `/runtimes/dsh-${version}/bin.js`,
          installedAt: new Date().toISOString()
        }
      ]
    }
    const manager = createPluginManager({
      ...base,
      installer,
      defaultRegistry: () => 'npmjs',
      securityEnabled: () => true,
      securityChecker: {
        check: async (input) => ({
          ...disabledSecurityReport(input.spec),
          verdict: 'pass' as const,
          fingerprint: 'sha512-test-artifact',
          essentialComplete: true
        })
      },
      artifactPreparer: {
        prepare: async () => ({
          path: '/test-artifacts/alpha.tgz',
          integrity: 'sha512-test-artifact',
          dispose: async () => undefined
        })
      }
    })
    const instance = localInstance({ id: randomUUID() })
    await manager.check(instance, 'alpha-plugin')
    // 运行时换成另一个已装版本：旧基线里的清单与兼容判断不再适用。
    version = '0.2.0'
    const approval = await manager.previewUpgradeQueueApproval(instance, 'alpha-plugin', '1.2.0', {
      registry: 'npmjs'
    })
    expect(approval.previewSource).toBe('fresh')
    expect(approval.plan.dshVersion).toBe('0.2.0')
  })
  it('keeps an enqueued approval usable after the preview TTL elapses', async () => {
    // fake Date 必须先于 setup：确认模块创建时捕获的就是假时钟。
    vi.useFakeTimers({ toFake: ['Date'] })
    const fixture = setup()
    await fixture.checked()
    try {
      const hold = deferred(),
        entered = deferred()
      const original = fixture.managed.getMockImplementation()!
      fixture.managed.mockImplementation(async (...args) => {
        if (args[1][0] === 'store' && args[1].includes('alpha-plugin@1.2.0')) {
          entered.resolve()
          await hold.promise
        }
        return original(...args)
      })
      await fixture.enqueue('alpha-plugin')
      await entered.promise
      await fixture.enqueue('beta-plugin')
      // 等待期间远远超过预览的 10 分钟有效期：已接受的队列项不能被当作确认变化。
      vi.setSystemTime(Date.now() + 11 * 60_000)
      hold.resolve()
      await fixture.manager.drainUpgradeQueues()
      const rows = await fixture.manager.operations(fixture.instance)
      expect(rows.map((row) => row.phase)).toEqual(['done', 'done'])
    } finally {
      vi.useRealTimers()
    }
  })
  it('rejects an enqueue after its own preview TTL and accepts one within it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const fixture = setup()
    await fixture.checked()
    try {
      const base = Date.now()
      const late = await fixture.preview('alpha-plugin')
      vi.setSystemTime(base + 11 * 60_000)
      await expect(
        fixture.manager.enqueueUpgrade(fixture.instance, {
          approvalId: late.approvalId,
          operationId: randomUUID(),
          securityAcknowledged: false,
          compatibilityAcknowledged: false
        })
      ).rejects.toThrow(/已过期/)

      const fresh = await fixture.preview('beta-plugin')
      vi.setSystemTime(base + 20 * 60_000)
      const accepted = await fixture.manager.enqueueUpgrade(fixture.instance, {
        approvalId: fresh.approvalId,
        operationId: randomUUID(),
        securityAcknowledged: false,
        compatibilityAcknowledged: false
      })
      expect(['queued', 'running', 'done']).toContain(accepted.phase)
      await fixture.manager.drainUpgradeQueues()
    } finally {
      vi.useRealTimers()
    }
  })
  it('previews from the stable snapshot while an upgrade writes the profile', async () => {
    const fixture = setup()
    // 没有「检查更新」留下的基线：清单快照只能来自列表渲染。
    await fixture.manager.list(fixture.instance)
    const hold = deferred(),
      entered = deferred()
    const original = fixture.managed.getMockImplementation()!
    fixture.managed.mockImplementation(async (...args) => {
      if (args[1][0] === 'store' && args[1].includes('alpha-plugin@1.2.0')) {
        entered.resolve()
        await hold.promise
      }
      return original(...args)
    })
    await fixture.enqueue('alpha-plugin')
    await entered.promise
    const listCalls = () =>
      fixture.run.mock.calls.filter(([, args]) => args.includes('list')).length
    const before = listCalls()
    const approval = await fixture.preview('beta-plugin')
    expect(approval.previewSource).toBe('fresh')
    expect(approval.plan.installedVersion).toBe('1.1.0')
    expect(listCalls()).toBe(before)
    const accepted = await fixture.manager.enqueueUpgrade(fixture.instance, {
      approvalId: approval.approvalId,
      operationId: randomUUID(),
      securityAcknowledged: false,
      compatibilityAcknowledged: false
    })
    expect(accepted.phase).toBe('queued')
    hold.resolve()
    await fixture.manager.drainUpgradeQueues()
    const rows = await fixture.manager.operations(fixture.instance)
    expect(rows.map((row) => row.phase)).toEqual(['done', 'done'])
  })
  it('refuses a direct upgrade before mutating when the dependency preflight fails', async () => {
    const id = randomUUID()
    const root = await mkdtemp(join(tmpdir(), 'dsh-hub-preflight-manager-'))
    const profileDir = join(root, 'homes', id, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(
      join(profileDir, 'package.json'),
      JSON.stringify({ name: 'profile', private: true, dependencies: {} })
    )
    const preflightRun = vi.fn<CommandRunner>(async () => ({
      code: 1,
      stdout: '',
      stderr:
        '× adding a new package\n╰─▶ Could not install from "missing.tgz" as it does not exist.'
    }))
    try {
      const fixture = setup(
        {
          dataRoot: root,
          pnpmPreflight: { command: '/fixture/pnpm', prefixArgs: [], env: {} },
          preflightRun
        },
        { id }
      )
      await expect(
        fixture.manager.upgrade(fixture.instance, 'alpha-plugin', '1.2.0', { registry: 'npmjs' })
      ).rejects.toThrow(/升级前依赖预检失败/)
      await expect(
        fixture.manager.upgrade(fixture.instance, 'alpha-plugin', '1.2.0', { registry: 'npmjs' })
      ).rejects.toThrow(/missing\.tgz/)
      expect(fixture.managed).not.toHaveBeenCalled()
      const rows = await fixture.manager.operations(fixture.instance)
      expect(rows.find((row) => row.name === 'alpha-plugin')?.phase).toBe('error')
      expect(preflightRun).toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it('preflights only the first queued upgrade and then upgrades the rest without it', async () => {
    const id = randomUUID()
    const root = await mkdtemp(join(tmpdir(), 'dsh-hub-preflight-queue-'))
    const profileDir = join(root, 'homes', id, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(
      join(profileDir, 'package.json'),
      JSON.stringify({ name: 'profile', private: true, dependencies: {} })
    )
    const preflightRun = vi.fn<CommandRunner>(async () => ({ code: 0, stdout: '', stderr: '' }))
    try {
      const fixture = setup(
        {
          dataRoot: root,
          pnpmPreflight: { command: '/fixture/pnpm', prefixArgs: [], env: {} },
          preflightRun
        },
        { id }
      )
      await fixture.checked()
      await fixture.enqueue('alpha-plugin')
      await fixture.enqueue('beta-plugin')
      await fixture.manager.drainUpgradeQueues()
      const rows = await fixture.manager.operations(fixture.instance)
      expect(rows.map((row) => row.phase)).toEqual(['done', 'done'])
      expect(preflightRun).toHaveBeenCalledOnce()
      expect(preflightRun.mock.calls[0]?.[1]).toContain('alpha-plugin@1.2.0')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    { preview: 'skip', execution: 'pass', phase: 'done' },
    { preview: 'pass', execution: 'skip', phase: 'done' },
    { preview: 'skip', execution: 'warn', phase: 'error' }
  ] as const)(
    'compares vulnerability conclusions instead of exact check values ($preview → $execution)',
    async ({ preview, execution, phase }) => {
      const fixture = setup()
      let level: 'skip' | 'pass' | 'warn' = preview
      fixture.check.mockImplementation(async (input) => {
        const report = disabledSecurityReport(input.spec)
        const code =
          level === 'skip' ? 'vuln.unavailable' : level === 'warn' ? 'vuln.known' : 'vuln.none'
        const params: Record<string, number> = level === 'warn' ? { count: 1 } : {}
        return {
          ...report,
          verdict: 'pass' as const,
          fingerprint: 'sha512-test-artifact',
          essentialComplete: true,
          partial: level === 'skip',
          checks: [
            {
              id: 'vulnerabilities' as const,
              level,
              code,
              params,
              findingCodes: level === 'warn' ? ['vuln.known'] : []
            }
          ],
          facts: { ...report.facts, registry: input.registry }
        }
      })
      await fixture.checked()
      const approval = await fixture.preview('beta-plugin')
      expect(approval.report.partial).toBe(preview === 'skip')
      level = execution
      const accepted = await fixture.manager.enqueueUpgrade(fixture.instance, {
        approvalId: approval.approvalId,
        operationId: randomUUID(),
        securityAcknowledged: false,
        compatibilityAcknowledged: false
      })
      expect(['queued', 'running', 'done']).toContain(accepted.phase)
      await fixture.manager.drainUpgradeQueues()
      const rows = await fixture.manager.operations(fixture.instance)
      expect(rows[0]).toMatchObject({ phase })
      if (phase === 'error')
        expect(rows[0]).toMatchObject({ pauseReason: { code: 'confirmation-changed' } })
    }
  )
  it('does not treat a scan-coverage note as a changed confirmation', async () => {
    const fixture = setup()
    let covered = false
    fixture.check.mockImplementation(async (input) => {
      const report = disabledSecurityReport(input.spec)
      const partial = !covered
      return {
        ...report,
        verdict: 'pass' as const,
        fingerprint: 'sha512-test-artifact',
        essentialComplete: true,
        partial,
        checks: [
          {
            id: 'content' as const,
            level: 'pass' as const,
            code: 'content.clean',
            params: {},
            findingCodes: partial ? ['content.partial'] : []
          }
        ],
        findings: partial
          ? [{ code: 'content.partial', level: 'info' as const, count: 1, evidence: [], refs: [] }]
          : [],
        facts: { ...report.facts, registry: input.registry }
      }
    })
    await fixture.checked()
    const approval = await fixture.preview('beta-plugin')
    expect(approval.report.partial).toBe(true)
    covered = true
    await fixture.manager.enqueueUpgrade(fixture.instance, {
      approvalId: approval.approvalId,
      operationId: randomUUID(),
      securityAcknowledged: false,
      compatibilityAcknowledged: false
    })
    await fixture.manager.drainUpgradeQueues()
    expect((await fixture.manager.operations(fixture.instance))[0]).toMatchObject({
      phase: 'done'
    })
  })
})
