import { describe, expect, it, vi } from 'vitest'
import type { LocalInstance } from '@shared/contracts'
import type { CommandResult } from './exec-file'
import {
  createPluginVersionCatalogReader,
  type PluginVersionCatalogDeps
} from './plugin-version-catalog'

const INSTANCE = { id: 'local-1', name: 'Local', transport: 'local' } as LocalInstance
const CURRENT = { name: 'demo-plugin', version: '1.0.0' }
const RESOLVED = { entry: '/dsh/bin.js', version: '0.2.3' }
const result = (answer: unknown): CommandResult => ({
  code: 0,
  stdout: JSON.stringify(answer),
  stderr: ''
})
const manifest = (version: string, extra: Record<string, unknown> = {}) => ({
  name: CURRENT.name,
  version,
  dsh: { bundle: { patch: 'cordis.patch.yml' } },
  ...extra
})

function build(listing: unknown, metadata: Record<string, unknown> = {}) {
  const runPlugin = vi.fn<PluginVersionCatalogDeps['runPlugin']>(async (_instance, args) => {
    if (args[1] === CURRENT.name) return result(listing)
    const version = args[1]?.slice(`${CURRENT.name}@`.length) ?? ''
    return result(metadata[version] ?? manifest(version))
  })
  return { runPlugin, reader: createPluginVersionCatalogReader({ runPlugin }) }
}

describe('plugin version catalog', () => {
  it('lists strict newer versions descending and recommends the highest compatible stable bundle', async () => {
    const { reader, runPlugin } = build(
      {
        versions: ['1.0.0', '1.1.0', '2.0.0-beta.1', '1.3.0', '1.2.0', 'bad', '01.9.0', '1.2.0'],
        time: { '1.0.0': 'installed-time', '1.1.0': 'new-time' },
        'dist-tags': { latest: '1.3.0', next: '2.0.0-beta.1', stable: '1.1.0' }
      },
      {
        '1.3.0': manifest('1.3.0', { engines: { dsh: '>=0.3.0' } }),
        '1.2.0': manifest('1.2.0', { deprecated: 'Unsupported' })
      }
    )
    const catalog = await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    expect(catalog.versions.map((candidate) => candidate.version)).toEqual([
      '2.0.0-beta.1',
      '1.3.0',
      '1.2.0',
      '1.1.0'
    ])
    expect(catalog).toMatchObject({
      name: CURRENT.name,
      current: '1.0.0',
      registry: 'npmjs',
      dshVersion: '0.2.3',
      recommended: '1.1.0',
      omitted: 0,
      publishedAt: 'installed-time'
    })
    expect(catalog.versions[0]).toMatchObject({
      prerelease: true,
      tags: ['next'],
      compatible: true
    })
    expect(catalog.versions[1]).toMatchObject({ compatible: false, dshPeer: '>=0.3.0' })
    expect(catalog.versions[2]?.deprecated).toBe('Unsupported')
    expect(catalog.versions[3]).toMatchObject({ publishedAt: 'new-time', tags: ['stable'] })
    expect(runPlugin.mock.calls[0]).toEqual([
      INSTANCE,
      ['view', CURRENT.name, 'versions', 'time', 'dist-tags', '--json'],
      RESOLVED,
      'npmjs',
      { timeoutMs: 20_000 }
    ])
    expect(runPlugin.mock.calls[1]?.[1]).toEqual([
      'view',
      'demo-plugin@2.0.0-beta.1',
      'name',
      'version',
      'engines',
      'peerDependencies',
      'deprecated',
      'dsh',
      '--json'
    ])
    expect(runPlugin.mock.calls.every((call) => call[3] === 'npmjs')).toBe(true)
    expect(runPlugin.mock.calls.every((call) => call[4]?.timeoutMs === 20_000)).toBe(true)
  })

  it.each([{ versions: '1.1.0' }, '1.1.0', ['1.1.0']])(
    'accepts a single version answer %j',
    async (listing) => {
      const { reader } = build(listing)
      expect((await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmmirror')).recommended).toBe(
        '1.1.0'
      )
    }
  )

  it('returns no updates without looking up any manifest', async () => {
    const { reader, runPlugin } = build({
      versions: ['0.9.0', '1.0.0', '1.0.0+build', 'v2.0.0'],
      time: { '1.0.0': 'installed-time' }
    })
    expect(await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')).toMatchObject({
      versions: [],
      recommended: null,
      omitted: 0,
      publishedAt: 'installed-time'
    })
    expect(runPlugin).toHaveBeenCalledTimes(1)
  })

  it('does not fall back to pre-release, deprecated, unsupported ranges or non-bundles', async () => {
    const { reader } = build(
      { versions: ['2.0.0-beta.1', '1.4.0', '1.3.0', '1.2.0', '1.1.0'] },
      {
        '1.4.0': manifest('1.4.0', { deprecated: 'retired' }),
        '1.3.0': manifest('1.3.0', { engines: { dsh: '0.2.x' } }),
        '1.2.0': manifest('1.2.0', { dsh: { bundle: {} } }),
        '1.1.0': manifest('1.1.0', { dsh: { bundle: 'cordis.patch.yml' } })
      }
    )
    const catalog = await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    expect(catalog.recommended).toBeNull()
    expect(catalog.versions[2]?.compatible).toBeNull()
    expect(catalog.versions[3]?.bundle).toBe(false)
    expect(catalog.versions[4]?.bundle).toBe(false)
  })

  it.each([
    { name: 'other-plugin', version: '1.1.0' },
    { name: CURRENT.name, version: '9.9.9' },
    { version: '1.1.0' },
    { name: CURRENT.name },
    null,
    []
  ])('never recommends an unverified manifest identity %j', async (identity) => {
    // Missing identity must remain missing rather than borrowing it from the query.
    const runPlugin: PluginVersionCatalogDeps['runPlugin'] = async (_instance, args) =>
      result(args[1] === CURRENT.name ? { versions: ['1.1.0'] } : identity)
    const catalog = await createPluginVersionCatalogReader({ runPlugin }).read(
      INSTANCE,
      CURRENT,
      RESOLVED,
      'npmjs'
    )
    expect(catalog.versions[0]).toMatchObject({ version: '1.1.0', bundle: false, compatible: null })
    expect(catalog.recommended).toBeNull()
  })

  it('keeps failed metadata candidates unknown and continues the other lookups', async () => {
    const runPlugin: PluginVersionCatalogDeps['runPlugin'] = async (_instance, args) => {
      if (args[1] === CURRENT.name)
        return result({ versions: ['1.1.0', '1.2.0', '1.3.0', '1.4.0'] })
      if (args[1]?.endsWith('@1.4.0')) throw new Error('Offline')
      if (args[1]?.endsWith('@1.3.0')) return { code: 1, stdout: '{}', stderr: 'Unavailable' }
      if (args[1]?.endsWith('@1.2.0')) return { code: 0, stdout: 'not-json', stderr: '' }
      return result(manifest('1.1.0'))
    }
    const catalog = await createPluginVersionCatalogReader({ runPlugin }).read(
      INSTANCE,
      CURRENT,
      RESOLVED,
      'npmjs'
    )
    expect(catalog.versions.slice(0, 3).map((candidate) => candidate.compatible)).toEqual([
      null,
      null,
      null
    ])
    expect(catalog.recommended).toBe('1.1.0')
  })

  it.each([
    { code: 1, stdout: '', stderr: 'private-token' },
    { code: 0, stdout: 'not-json', stderr: '' },
    result({ version: '1.2.0' }),
    result({ versions: null }),
    result({ versions: 5 })
  ])('rejects initial directory failure without legacy latest fallback', async (answer) => {
    const runPlugin = vi.fn<PluginVersionCatalogDeps['runPlugin']>(async () => answer)
    await expect(
      createPluginVersionCatalogReader({ runPlugin }).read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    ).rejects.toMatchObject({
      code: 'io-error',
      message: '无法读取 demo-plugin 的版本目录，请检查插件源或网络后重试'
    })
    expect(runPlugin).toHaveBeenCalledTimes(1)
  })

  it('limits manifest lookups to twenty and never exceeds four concurrent requests', async () => {
    const listed = Array.from({ length: 25 }, (_item, index) => `1.${index + 1}.0`)
    let active = 0
    let peak = 0
    let lookups = 0
    const runPlugin: PluginVersionCatalogDeps['runPlugin'] = async (_instance, args) => {
      if (args[1] === CURRENT.name) return result({ versions: [...listed, 'bad', '1.25.0'] })
      active++
      lookups++
      peak = Math.max(peak, active)
      await Promise.resolve()
      active--
      return result(manifest(args[1]?.slice(`${CURRENT.name}@`.length) ?? ''))
    }
    const catalog = await createPluginVersionCatalogReader({ runPlugin }).read(
      INSTANCE,
      CURRENT,
      RESOLVED,
      'npmjs'
    )
    expect(catalog.versions.map((candidate) => candidate.version)).toEqual(
      [...listed].reverse().slice(0, 20)
    )
    expect(catalog.omitted).toBe(5)
    expect(lookups).toBe(20)
    expect(peak).toBe(4)
    expect(active).toBe(0)
  })

  it('passes cancellation to the runner and never swallows it as unknown metadata', async () => {
    const controller = new AbortController()
    const reason = new Error('Cancelled')
    const runPlugin = vi.fn<PluginVersionCatalogDeps['runPlugin']>(
      async (_instance, args, _resolved, _registry, options) => {
        expect(options?.signal).toBe(controller.signal)
        expect(options?.timeoutMs).toBe(20_000)
        if (args[1] === CURRENT.name) return result({ versions: ['1.1.0', '1.2.0'] })
        controller.abort(reason)
        throw reason
      }
    )
    await expect(
      createPluginVersionCatalogReader({ runPlugin }).read(
        INSTANCE,
        CURRENT,
        RESOLVED,
        'npmjs',
        controller.signal
      )
    ).rejects.toBe(reason)
    expect(runPlugin).toHaveBeenCalledTimes(2)
    runPlugin.mockClear()
    await expect(
      createPluginVersionCatalogReader({ runPlugin }).read(
        INSTANCE,
        CURRENT,
        RESOLVED,
        'npmjs',
        controller.signal
      )
    ).rejects.toBe(reason)
    expect(runPlugin).not.toHaveBeenCalled()
  })

  it('uses the injected execution timeout for hanging manifests and keeps healthy candidates', async () => {
    vi.useFakeTimers()
    try {
      const budgets: number[] = []
      const runPlugin: PluginVersionCatalogDeps['runPlugin'] = async (
        _instance,
        args,
        _resolved,
        _registry,
        options
      ) => {
        const timeoutMs = options?.timeoutMs
        if (timeoutMs === undefined) throw new Error('Missing execution budget')
        budgets.push(timeoutMs)
        if (args[1] === CURRENT.name)
          return result({ versions: ['1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0'] })
        if (args[1]?.endsWith('@1.5.0'))
          return new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('Command timed out')), timeoutMs)
          })
        return result(manifest(args[1]?.slice(`${CURRENT.name}@`.length) ?? ''))
      }
      const pending = createPluginVersionCatalogReader({ runPlugin }).read(
        INSTANCE,
        CURRENT,
        RESOLVED,
        'npmjs'
      )
      await vi.advanceTimersByTimeAsync(20_000)
      const catalog = await pending
      expect(budgets).toEqual(Array(6).fill(20_000))
      expect(catalog.versions[0]).toMatchObject({
        version: '1.5.0',
        compatible: null,
        bundle: false
      })
      expect(catalog.versions.slice(1).every((candidate) => candidate.compatible === true)).toBe(
        true
      )
      expect(catalog.recommended).toBe('1.4.0')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an initial lookup timeout as a directory failure', async () => {
    vi.useFakeTimers()
    try {
      const runPlugin: PluginVersionCatalogDeps['runPlugin'] = async (
        _instance,
        _args,
        _resolved,
        _registry,
        options
      ) =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('Command timed out')), options?.timeoutMs)
        })
      const pending = createPluginVersionCatalogReader({ runPlugin }).read(
        INSTANCE,
        CURRENT,
        RESOLVED,
        'npmjs'
      )
      const rejected = expect(pending).rejects.toMatchObject({ code: 'io-error' })
      await vi.advanceTimersByTimeAsync(20_000)
      await rejected
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses a cached version manifest on the next read and re-evaluates it for the running dsh', async () => {
    const { reader, runPlugin } = build(
      { versions: ['1.1.0'] },
      { '1.1.0': manifest('1.1.0', { peerDependencies: { '@deepseek-ai/dsh': '>=0.3.0' } }) }
    )
    const first = await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    expect(first.versions[0]).toMatchObject({ compatible: false, dshPeer: '>=0.3.0' })
    expect(runPlugin).toHaveBeenCalledTimes(2)

    // 第二次读取：目录仍要现查，逐版本 manifest 命中缓存，不再起子进程。
    const second = await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    expect(runPlugin).toHaveBeenCalledTimes(3)
    expect(runPlugin.mock.calls.at(-1)?.[1]).toEqual([
      'view',
      CURRENT.name,
      'versions',
      'time',
      'dist-tags',
      '--json'
    ])
    expect(second.versions[0]).toMatchObject({ compatible: false, dshPeer: '>=0.3.0' })

    // 同一份 manifest 按另一个 dsh 版本重算兼容性，不复用上次的结论。
    const other = await reader.read(INSTANCE, CURRENT, { ...RESOLVED, version: '0.3.1' }, 'npmjs')
    expect(runPlugin).toHaveBeenCalledTimes(4)
    expect(other.versions[0]).toMatchObject({ compatible: true, dshPeer: '>=0.3.0' })
  })

  it('does not cache a manifest whose identity does not match the query', async () => {
    const runPlugin = vi.fn<PluginVersionCatalogDeps['runPlugin']>(async (_instance, args) =>
      result(args[1] === CURRENT.name ? { versions: ['1.1.0'] } : { version: '9.9.9' })
    )
    const reader = createPluginVersionCatalogReader({ runPlugin })
    await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    expect(runPlugin).toHaveBeenCalledTimes(2)
    await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    // 身份不符的应答不能当命中用：第二次仍要现查。
    expect(runPlugin).toHaveBeenCalledTimes(4)
  })

  it('does not share cached manifests across registries', async () => {
    const { reader, runPlugin } = build({ versions: ['1.1.0'] })
    await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmjs')
    expect(runPlugin).toHaveBeenCalledTimes(2)
    await reader.read(INSTANCE, CURRENT, RESOLVED, 'npmmirror')
    expect(runPlugin).toHaveBeenCalledTimes(4)
  })

  it('rejects unsafe package names and unknown installed versions before running a command', async () => {
    const { reader, runPlugin } = build({ versions: [] })
    await expect(
      reader.read(INSTANCE, { name: '--registry', version: '1.0.0' }, RESOLVED, 'npmjs')
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(
      reader.read(INSTANCE, { ...CURRENT, version: 'unknown' }, RESOLVED, 'npmjs')
    ).rejects.toMatchObject({ code: 'invalid-state' })
    expect(runPlugin).not.toHaveBeenCalled()
  })
})
