import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginVersionCatalog } from '@shared/contracts'
import {
  createPluginStateCoordinator,
  createPluginStateStore,
  type PluginCheckState,
  type PluginStateStore
} from './plugin-state'

const dirs: string[] = []
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-state-'))
  dirs.push(dir)
  return dir
}

/** 空状态（读取失败 / 未写过时的期望值）。 */
const EMPTY: PluginCheckState = {
  lastCheckedAt: null,
  updates: {},
  published: {},
  bundleIndex: {},
  runtimeVersion: null,
  autoDisabled: [],
  versionLocks: {}
}

const CATALOG: PluginVersionCatalog = {
  name: 'demo',
  current: '1.0.0',
  registry: 'npmjs',
  dshVersion: '0.2.2',
  versions: [
    {
      version: '1.1.0',
      publishedAt: null,
      tags: ['latest'],
      prerelease: false,
      deprecated: null,
      bundle: true,
      compatible: null,
      dshPeer: null
    }
  ],
  omitted: 0,
  recommended: null,
  publishedAt: null
}

const RECORD = {
  current: '1.0.0',
  latest: '1.1.0',
  compatible: false,
  dshPeer: null,
  dshVersion: '0.2.2'
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('createPluginStateStore', () => {
  it('未写过时返回空状态（lastCheckedAt=null，无更新项）', async () => {
    const store = createPluginStateStore(await tempRoot())
    expect(await store.read('inst-1')).toEqual(EMPTY)
  })

  it('写入后可读回（含插件检查摘要与发布时间快照）', async () => {
    const store = createPluginStateStore(await tempRoot())
    await store.write('inst-1', {
      lastCheckedAt: '2026-09-29T10:00:00.000Z',
      bundleIndex: { 'dsh-better-sidebar': 7 },
      runtimeVersion: null,
      autoDisabled: [],
      versionLocks: {},
      updates: {
        'dsh-better-sidebar': {
          current: '0.23.0',
          latest: '0.24.1',
          compatible: true,
          dshPeer: '^0.2.0-rc.1',
          dshVersion: '0.2.0-rc.1'
        }
      },
      published: { 'dsh-better-sidebar': { version: '0.24.1', at: '2026-09-28T15:37:38.360Z' } }
    })
    const state = await store.read('inst-1')
    expect(state.lastCheckedAt).toBe('2026-09-29T10:00:00.000Z')
    expect(state.updates['dsh-better-sidebar']?.current).toBe('0.23.0')
    expect(state.updates['dsh-better-sidebar']?.latest).toBe('0.24.1')
    expect(state.updates['dsh-better-sidebar']?.compatible).toBe(true)
    expect(state.bundleIndex['dsh-better-sidebar']).toBe(7)
    expect(state.published['dsh-better-sidebar']).toEqual({
      version: '0.24.1',
      at: '2026-09-28T15:37:38.360Z'
    })
  })

  it('不同实例互不影响', async () => {
    const store = createPluginStateStore(await tempRoot())
    await store.write('inst-1', {
      lastCheckedAt: 'a',
      updates: {},
      published: {},
      bundleIndex: {},
      runtimeVersion: null,
      autoDisabled: [],
      versionLocks: {}
    })
    expect(await store.read('inst-2')).toEqual(EMPTY)
  })

  it('文件损坏或字段类型不对时按空状态处理，不抛错', async () => {
    const root = await tempRoot()
    const store = createPluginStateStore(root)
    // 非法 JSON
    await store.write('broken', {
      lastCheckedAt: null,
      updates: {},
      published: {},
      bundleIndex: {},
      runtimeVersion: null,
      autoDisabled: [],
      versionLocks: {}
    })
    await writeFile(join(root, 'plugin-state', 'broken.json'), '{not json', 'utf8')
    expect(await store.read('broken')).toEqual(EMPTY)

    // 脏字段：缺 latest / 缺「检查时的已装版本」的更新项、缺 version/at 的发布时间快照被丢弃，其余保留
    await writeFile(
      join(root, 'plugin-state', 'dirty.json'),
      JSON.stringify({
        lastCheckedAt: 42,
        updates: {
          ok: { current: '0.9.0', latest: '1.0.0' },
          bad: { compatible: true },
          noCurrent: { latest: '1.0.0' }
        },
        published: {
          ok: { version: '1.0.0', at: '2026-09-28T15:37:38.360Z' },
          noVersion: { at: '2026-09-28T15:37:38.360Z' },
          noAt: { version: '1.0.0' },
          emptyAt: { version: '1.0.0', at: '' },
          wrongType: 'x'
        }
      }),
      'utf8'
    )
    const dirty = await store.read('dirty')
    expect(dirty.lastCheckedAt).toBeNull()
    expect(Object.keys(dirty.updates)).toEqual(['ok'])
    expect(dirty.updates.ok?.compatible).toBe(true)
    expect(dirty.published).toEqual({
      ok: { version: '1.0.0', at: '2026-09-28T15:37:38.360Z' }
    })
  })

  it('旧状态迁移为未锁定，原启用顺序和自动禁用记录保留', async () => {
    const root = await tempRoot()
    const store = createPluginStateStore(root)
    await store.write('inst-1', EMPTY)
    const legacy = {
      lastCheckedAt: null,
      updates: { demo: RECORD },
      published: {},
      bundleIndex: { demo: 3 },
      runtimeVersion: '0.2.2',
      autoDisabled: [{ name: 'demo', version: '1.0.0', dshVersion: '0.2.2' }]
    }
    await writeFile(join(root, 'plugin-state', 'inst-1.json'), JSON.stringify(legacy))
    expect(await store.read('inst-1')).toEqual({ ...legacy, versionLocks: {} })
  })

  it('有效目录和版本锁跨存储重建保留，未知兼容性不变成兼容', async () => {
    const root = await tempRoot()
    const store = createPluginStateStore(root)
    const state = {
      ...EMPTY,
      updates: { demo: { ...RECORD, catalog: CATALOG } },
      versionLocks: { locked: { version: '2.0.0', lockedAt: '2026-12-01T01:00:00.000Z' } }
    }
    await store.write('inst-1', state)
    expect(await createPluginStateStore(root).read('inst-1')).toEqual(state)
  })

  it.each([
    { ...CATALOG, name: 'another' },
    { ...CATALOG, current: '0.9.0' },
    { ...CATALOG, registry: 'https://untrusted.test' },
    { ...CATALOG, omitted: -1 },
    { ...CATALOG, recommended: false },
    { ...CATALOG, versions: [{ ...CATALOG.versions[0], compatible: 'true' }] },
    { ...CATALOG, versions: [{ ...CATALOG.versions[0], bundle: 'true' }] },
    { ...CATALOG, versions: [{ ...CATALOG.versions[0], tags: [3] }] },
    { ...CATALOG, versions: [{ ...CATALOG.versions[0], deprecated: undefined }] }
  ])('目录形状或身份不完整时只丢弃目录，不丢弃旧摘要 %#', async (catalog) => {
    const root = await tempRoot()
    const store = createPluginStateStore(root)
    await store.write('inst-1', EMPTY)
    await writeFile(
      join(root, 'plugin-state', 'inst-1.json'),
      JSON.stringify({ ...EMPTY, updates: { demo: { ...RECORD, catalog } } })
    )
    expect((await store.read('inst-1')).updates.demo).toEqual(RECORD)
  })

  it('损坏锁字段逐条丢弃，不影响其它锁和原有字段', async () => {
    const root = await tempRoot()
    const store = createPluginStateStore(root)
    await store.write('inst-1', EMPTY)
    await writeFile(
      join(root, 'plugin-state', 'inst-1.json'),
      JSON.stringify({
        ...EMPTY,
        versionLocks: {
          good: { version: '1.0.0', lockedAt: '2026-12-01T01:00:00.000Z' },
          noVersion: { lockedAt: 'a' },
          emptyVersion: { version: '', lockedAt: 'a' },
          noTime: { version: '1.0.0' },
          wrongTime: { version: '1.0.0', lockedAt: 42 },
          array: ['1.0.0', 'a']
        }
      })
    )
    expect((await store.read('inst-1')).versionLocks).toEqual({
      good: { version: '1.0.0', lockedAt: '2026-12-01T01:00:00.000Z' }
    })
  })
})

describe('createPluginStateCoordinator', () => {
  function memoryStore(): PluginStateStore {
    let state = structuredClone(EMPTY)
    return {
      read: async () => state,
      write: async (_id, next) => {
        state = next
      }
    }
  }

  it('同一存储对象共享入口，协调器不会重复包裹', () => {
    const store = memoryStore()
    const coordinator = createPluginStateCoordinator(store)
    expect(createPluginStateCoordinator(store)).toBe(coordinator)
    expect(createPluginStateCoordinator(coordinator)).toBe(coordinator)
  })

  it('并发读改写读取前一次写入，独立字段不相互覆盖', async () => {
    const coordinator = createPluginStateCoordinator(memoryStore())
    await Promise.all([
      coordinator.update('inst-1', (state) => ({ ...state, bundleIndex: { demo: 4 } })),
      coordinator.update('inst-1', (state) => ({ ...state, updates: { demo: RECORD } })),
      coordinator.update('inst-1', (state) => ({ ...state, runtimeVersion: '0.2.2' }))
    ])
    expect(await coordinator.read('inst-1')).toEqual({
      ...EMPTY,
      bundleIndex: { demo: 4 },
      updates: { demo: RECORD },
      runtimeVersion: '0.2.2'
    })
  })

  it('读取的快照与底层fake store隔离', async () => {
    const store = memoryStore()
    const coordinator = createPluginStateCoordinator(store)
    const snapshot = await coordinator.read('inst-1')
    snapshot.bundleIndex.demo = 9
    expect((await store.read('inst-1')).bundleIndex).toEqual({})
  })

  it('写失败不污染fake store或增加修订，后续队列可以继续', async () => {
    const store = memoryStore()
    const write = store.write
    store.write = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockImplementation(write)
    const coordinator = createPluginStateCoordinator(store)
    await expect(
      coordinator.update('inst-1', (state) => {
        state.versionLocks.demo = { version: '1.0.0', lockedAt: 'a' }
        return state
      })
    ).rejects.toThrow('disk full')
    expect((await coordinator.read('inst-1')).versionLocks).toEqual({})
    expect(coordinator.revision('inst-1')).toBe(0)
    expect(coordinator.revision('inst-1', 'demo')).toBe(0)
    await coordinator.update('inst-1', (state) => ({ ...state, bundleIndex: { demo: 3 } }))
    expect((await coordinator.read('inst-1')).bundleIndex).toEqual({ demo: 3 })
    expect(coordinator.revision('inst-1')).toBe(1)
  })

  it('null mutation 不写入也不增加修订', async () => {
    const store = memoryStore()
    const write = vi.spyOn(store, 'write')
    const coordinator = createPluginStateCoordinator(store)
    await coordinator.update('inst-1', () => null)
    expect(write).not.toHaveBeenCalled()
    expect(coordinator.revision('inst-1')).toBe(0)
  })
})
