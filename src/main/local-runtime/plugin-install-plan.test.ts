import { describe, expect, it, vi } from 'vitest'
import type { LocalInstance } from '@shared/contracts'
import { createInstallPlanResolver, type InstallPlanDeps } from './plugin-install-plan'
import { createRegistryMetadataReader } from './plugin-registry-meta'

const INSTANCE = { id: 'local-1', transport: 'local' } as LocalInstance
const RESOLVED = { entry: '/dsh/bin.js', version: '0.2.3' }
const manifest = (version: string, fields: Record<string, unknown> = {}) => ({
  name: 'demo-plugin',
  version,
  dsh: { bundle: { patch: 'cordis.patch.yml' } },
  ...fields
})

function build(initial: unknown, exact: unknown = initial) {
  const runPlugin = vi.fn<InstallPlanDeps['runPlugin']>(async (_instance, args) => ({
    code: 0,
    stdout: JSON.stringify(args[1] === 'demo-plugin' ? initial : exact),
    stderr: ''
  }))
  const listPlugins = vi.fn<InstallPlanDeps['listPlugins']>(async () => [])
  const reader = createRegistryMetadataReader({
    runPlugin,
    defaultRegistry: () => 'npmjs',
    isRegistryNotFound: () => false
  })
  const viewVersionMeta = vi.fn(reader.viewVersionMeta)
  const plan = createInstallPlanResolver({
    resolveDshEntry: async () => RESOLVED,
    listPlugins,
    runPlugin,
    viewVersionMeta
  })
  return { plan, runPlugin, viewVersionMeta, listPlugins }
}

describe('installation plan compatibility', () => {
  it('skips the profile listing when the caller supplies the installed version', async () => {
    const { plan, listPlugins } = build(manifest('1.0.0'))
    const result = await plan(INSTANCE, 'demo-plugin@1.0.0', 'npmjs', { installedVersion: '0.9.0' })
    expect(result.installedVersion).toBe('0.9.0')
    expect(listPlugins).not.toHaveBeenCalled()
  })

  it.each([
    [
      { engines: { dsh: '>=0.3.0' }, peerDependencies: { '@deepseek-ai/dsh': '*' } },
      false,
      '>=0.3.0'
    ],
    [
      { engines: { dsh: '^0.2.0' }, peerDependencies: { '@deepseek-ai/dsh': '>=0.3.0' } },
      true,
      '^0.2.0'
    ],
    [{ engines: { dsh: '^0.2.0' }, peerDependencies: [] }, true, '^0.2.0'],
    [{ engines: [], peerDependencies: {} }, null, null],
    [{ engines: { dsh: 7 }, peerDependencies: { '@deepseek-ai/dsh': '*' } }, null, null],
    [{ peerDependencies: { '@deepseek-ai/dsh': 7 } }, null, null],
    [{ peerDependencies: [] }, null, null],
    [{ engines: { dsh: '0.2.x' } }, null, '0.2.x'],
    [{}, true, null]
  ])('uses raw manifest declarations %j', async (fields, compatible, dshPeer) => {
    const { plan } = build(manifest('1.0.0', fields))
    expect(await plan(INSTANCE, 'demo-plugin@1.0.0', 'npmjs')).toMatchObject({
      compatible,
      dshPeer
    })
  })

  it('reuses matching initial identity and engine declaration for bare/latest/tag inputs', async () => {
    for (const input of ['demo-plugin', 'demo-plugin@latest', 'demo-plugin@beta']) {
      const initial = manifest('1.0.0', {
        versions: ['1.0.0'],
        'dist-tags': { latest: '1.0.0', beta: '1.0.0' },
        engines: { dsh: '>=0.3.0' },
        peerDependencies: { '@deepseek-ai/dsh': '*' }
      })
      const { plan, runPlugin, viewVersionMeta } = build(initial)
      expect(await plan(INSTANCE, input, 'npmjs')).toMatchObject({
        targetVersion: '1.0.0',
        compatible: false,
        dshPeer: '>=0.3.0'
      })
      expect(runPlugin.mock.calls[0]?.[1]).toEqual([
        'view',
        'demo-plugin',
        'name',
        'version',
        'versions',
        'dist-tags',
        'engines',
        'peerDependencies',
        'dsh',
        'time',
        '--json'
      ])
      expect(viewVersionMeta).not.toHaveBeenCalled()
    }
  })

  it('refetches the selected version and uses only its engine declaration', async () => {
    const initial = manifest('1.0.0', {
      versions: ['1.0.0', '1.1.0'],
      engines: { dsh: '*' },
      peerDependencies: { '@deepseek-ai/dsh': '*' },
      time: { '1.1.0': 'wrong-time' }
    })
    const exact = manifest('1.1.0', {
      engines: { dsh: '>=0.3.0' },
      time: { '1.1.0': 'target-time' }
    })
    const { plan, viewVersionMeta } = build(initial, exact)
    expect(await plan(INSTANCE, 'demo-plugin', 'npmjs')).toMatchObject({
      targetVersion: '1.1.0',
      compatible: false,
      dshPeer: '>=0.3.0',
      publishedAt: 'target-time'
    })
    expect(viewVersionMeta).toHaveBeenCalledWith(
      INSTANCE,
      'demo-plugin',
      '1.1.0',
      RESOLVED,
      'npmjs'
    )
  })

  it('does not turn malformed initial peers into compatibility after matching identity', async () => {
    const initial = manifest('1.0.0', { versions: ['1.0.0'], peerDependencies: [] })
    expect(await build(initial).plan(INSTANCE, 'demo-plugin', 'npmjs')).toMatchObject({
      compatible: null
    })
  })

  it.each([
    {},
    { name: 'other-plugin', version: '1.0.0' },
    { name: 'demo-plugin', version: '2.0.0' }
  ])('rejects unverified exact identity %j', async (identity) => {
    await expect(
      build(identity).plan(INSTANCE, 'demo-plugin@1.0.0', 'npmjs')
    ).rejects.toMatchObject({ code: 'invalid-state' })
  })

  it('rejects a mismatching initial name even when its viewed version is selected', async () => {
    const initial = manifest('1.0.0', { name: 'other-plugin', versions: ['1.0.0'] })
    await expect(build(initial).plan(INSTANCE, 'demo-plugin', 'npmjs')).rejects.toMatchObject({
      code: 'invalid-state'
    })
  })
})
