import { describe, expect, it, vi } from 'vitest'
import type { LocalInstance } from '@shared/contracts'
import {
  createProfileInventoryCache,
  type ProfileInventory,
  type ProfileInventoryCacheDeps
} from './plugin-inventory-cache'

const INSTANCE = { id: 'inst-1', name: 'local', transport: 'local' } as LocalInstance
const RESOLVED = { entry: '/dsh/bin.js', version: '0.2.3' }
const DIR = '/profiles/web'

function build(overrides: Partial<ProfileInventoryCacheDeps> = {}) {
  const load = vi.fn<ProfileInventoryCacheDeps['load']>(async () => ({
    dependencies: { 'demo-plugin': { version: '1.0.0' } },
    bundles: ['demo-plugin']
  }))
  let fingerprint = 'fp-1'
  let busy = false
  let clock = 1_000
  const deps: ProfileInventoryCacheDeps = {
    profileDir: () => DIR,
    fingerprint: async () => fingerprint,
    busy: () => busy,
    load,
    now: () => clock,
    ...overrides
  }
  const cache = createProfileInventoryCache(deps)
  return {
    cache,
    load,
    setFingerprint: (value: string) => {
      fingerprint = value
    },
    setBusy: (value: boolean) => {
      busy = value
    },
    advance: (ms: number) => {
      clock += ms
    }
  }
}

describe('profile inventory cache', () => {
  it('并发读取只起一次子进程，并复用同一份清单', async () => {
    const { cache, load } = build()
    const [first, second] = await Promise.all([
      cache.read(INSTANCE, RESOLVED),
      cache.read(INSTANCE, RESOLVED)
    ])
    expect(load).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
  })

  it('指纹未变且未过期时命中缓存，过期后重新读取', async () => {
    const { cache, load, advance } = build()
    await cache.read(INSTANCE, RESOLVED)
    await cache.read(INSTANCE, RESOLVED)
    expect(load).toHaveBeenCalledTimes(1)
    advance(5_000)
    await cache.read(INSTANCE, RESOLVED)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('profile 指纹变化后重新读取', async () => {
    const { cache, load, setFingerprint } = build()
    await cache.read(INSTANCE, RESOLVED)
    setFingerprint('fp-2')
    await cache.read(INSTANCE, RESOLVED)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('显式失效后重新读取', async () => {
    const { cache, load } = build()
    await cache.read(INSTANCE, RESOLVED)
    cache.invalidate(DIR)
    await cache.read(INSTANCE, RESOLVED)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('写窗口内既不读缓存也不写缓存', async () => {
    const { cache, load, setBusy } = build()
    await cache.read(INSTANCE, RESOLVED)
    setBusy(true)
    await cache.read(INSTANCE, RESOLVED)
    await cache.read(INSTANCE, RESOLVED)
    expect(load).toHaveBeenCalledTimes(3)
    setBusy(false)
    // 写窗口结束后回到之前的缓存条目（指纹未变、未过期）。
    await cache.read(INSTANCE, RESOLVED)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('读取失败不留在缓存里，下一次重新读取', async () => {
    const failure = new Error('list failed')
    const load = vi
      .fn<ProfileInventoryCacheDeps['load']>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({
        dependencies: {},
        bundles: null
      } satisfies ProfileInventory)
    const { cache } = build({ load })
    await expect(cache.read(INSTANCE, RESOLVED)).rejects.toBe(failure)
    await expect(cache.read(INSTANCE, RESOLVED)).resolves.toEqual({
      dependencies: {},
      bundles: null
    })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('dsh 入口不同不共享结果，也不共享失败', async () => {
    const failure = new Error('list failed')
    const load = vi
      .fn<ProfileInventoryCacheDeps['load']>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({
        dependencies: { 'demo-plugin': { version: '1.0.0' } },
        bundles: ['demo-plugin']
      })
    const { cache } = build({ load })
    const other = { entry: '/other/dsh/bin.js', version: '0.2.4' }
    await expect(cache.read(INSTANCE, RESOLVED)).rejects.toBe(failure)
    // 同一 profile、另一份 dsh 入口：自己读一次，不继承前一位的失败。
    await expect(cache.read(INSTANCE, other)).resolves.toMatchObject({ bundles: ['demo-plugin'] })
    expect(load).toHaveBeenCalledTimes(2)
    // 两个入口各占一槽：交替读取互不挤掉对方。
    await cache.read(INSTANCE, RESOLVED)
    await cache.read(INSTANCE, other)
    expect(load).toHaveBeenCalledTimes(3)
    // 显式作废按 profile 清掉所有入口槽。
    cache.invalidate(DIR)
    await cache.read(INSTANCE, RESOLVED)
    await cache.read(INSTANCE, other)
    expect(load).toHaveBeenCalledTimes(5)
  })

  it('交给调用方的清单只读', async () => {
    const { cache } = build()
    const snapshot = await cache.read(INSTANCE, RESOLVED)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.dependencies)).toBe(true)
    expect(Object.isFrozen(snapshot.dependencies['demo-plugin'])).toBe(true)
  })

  it('并发读取共享同一次失败，且各自都拿到原始错误', async () => {
    const failure = new Error('list failed')
    const load = vi.fn<ProfileInventoryCacheDeps['load']>(async () => {
      throw failure
    })
    const { cache } = build({ load })
    const results = await Promise.allSettled([
      cache.read(INSTANCE, RESOLVED),
      cache.read(INSTANCE, RESOLVED)
    ])
    expect(load).toHaveBeenCalledTimes(1)
    expect(results.map((item) => item.status)).toEqual(['rejected', 'rejected'])
    for (const item of results) {
      expect(item.status === 'rejected' && item.reason).toBe(failure)
    }
  })
})
