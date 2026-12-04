import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createPluginUpdatePolicy } from './plugin-update-policy'
import { createCheckStateWriter } from './plugin-check-state'
import { createPluginStateCoordinator, createPluginStateStore } from './plugin-state'
import { memoryStore, stateWith } from './plugin-manager.testkit'

const RECORD = {
  current: '1.0.0',
  latest: '1.1.0',
  compatible: true,
  dshPeer: null,
  dshVersion: '0.2.2'
}

describe('createPluginUpdatePolicy', () => {
  it('锁定保存、重启后保留；同名插件在其它实例不受影响', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-lock-'))
    try {
      const policy = createPluginUpdatePolicy(createPluginStateStore(root))
      await policy.setLocked('inst-1', 'demo', '1.0.0')
      const locks = await policy.getLocks('inst-1')
      expect(locks.demo).toEqual({ version: '1.0.0', lockedAt: expect.any(String) })
      const restarted = createPluginUpdatePolicy(createPluginStateStore(root))
      expect(await restarted.getLocks('inst-1')).toEqual(locks)
      expect(await restarted.getLocks('inst-2')).toEqual({})
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('锁定只清当前候选，保留发布时间、顺序与自动禁用记录', async () => {
    const store = memoryStore()
    const initial = stateWith({
      updates: { demo: RECORD, other: RECORD },
      published: { demo: { version: '1.0.0', at: 'a' } },
      bundleIndex: { demo: 4 },
      autoDisabled: [{ name: 'demo', version: '1.0.0', dshVersion: '0.2.2' }]
    })
    await store.write('inst-1', initial)
    const policy = createPluginUpdatePolicy(store)
    await policy.setLocked('inst-1', 'demo', '1.0.0')
    const state = await store.read('inst-1')
    expect(state.updates).toEqual({ other: RECORD })
    expect(state.published).toEqual(initial.published)
    expect(state.bundleIndex).toEqual(initial.bundleIndex)
    expect(state.autoDisabled).toEqual(initial.autoDisabled)
  })

  it('解除锁定清除策略，不自行产生检查结果；重复锁定保持时间和修订', async () => {
    const store = memoryStore()
    const coordinator = createPluginStateCoordinator(store)
    const policy = createPluginUpdatePolicy(coordinator)
    await policy.setLocked('inst-1', 'demo', '1.0.0')
    const locks = await policy.getLocks('inst-1')
    await policy.setLocked('inst-1', 'demo', '1.0.0')
    expect(await policy.getLocks('inst-1')).toEqual(locks)
    expect(coordinator.revision('inst-1', 'demo')).toBe(1)
    await policy.setLocked('inst-1', 'demo', null)
    expect(await policy.getLocks('inst-1')).toEqual({})
    expect(coordinator.revision('inst-1', 'demo')).toBe(2)
    expect((await store.read('inst-1')).updates).toEqual({})
  })

  it('锁保存失败透传且不增加修订，不假报锁定成功', async () => {
    const store = memoryStore()
    store.write = vi.fn().mockRejectedValue(new Error('disk full'))
    const coordinator = createPluginStateCoordinator(store)
    const policy = createPluginUpdatePolicy(coordinator)
    await expect(policy.setLocked('inst-1', 'demo', '1.0.0')).rejects.toThrow('disk full')
    expect(await policy.getLocks('inst-1')).toEqual({})
    expect(coordinator.revision('inst-1', 'demo')).toBe(0)
  })

  it('读取锁策略返回隔离快照，特殊名称不会触发对象原型写入', async () => {
    const store = memoryStore()
    const policy = createPluginUpdatePolicy(store)
    await policy.setLocked('inst-1', '__proto__', '1.0.0')
    const locks = await policy.getLocks('inst-1')
    expect(Object.hasOwn(locks, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(locks)).toBe(Object.prototype)
    locks.__proto__!.version = '2.0.0'
    expect((await policy.getLocks('inst-1')).__proto__?.version).toBe('1.0.0')
    await policy.setLocked('inst-1', '__proto__', null)
    expect(await policy.getLocks('inst-1')).toEqual({})
  })

  it('并发检查与锁定不丢其它插件或版本锁，旧回包不重建候选', async () => {
    const store = memoryStore()
    const policy = createPluginUpdatePolicy(store)
    const writerA = createCheckStateWriter(store)
    const writerB = createCheckStateWriter(store)
    await Promise.all([
      writerA.persistCheck('inst-1', 'demo', RECORD, null),
      policy.setLocked('inst-1', 'demo', '1.0.0'),
      writerB.persistCheck('inst-1', 'other', RECORD, null),
      writerA.persistCheck('inst-1', 'demo', RECORD, null)
    ])
    const state = await store.read('inst-1')
    expect(state.updates).toEqual({ other: RECORD })
    expect(state.versionLocks.demo?.version).toBe('1.0.0')
  })

  it('检查中锁定再解除也使原回包失效，但不丢其它插件在飞结果', async () => {
    const store = memoryStore()
    const coordinator = createPluginStateCoordinator(store)
    const policy = createPluginUpdatePolicy(coordinator)
    const writer = createCheckStateWriter(coordinator)
    const revision = coordinator.revision('inst-1', 'demo')
    const otherRevision = coordinator.revision('inst-1', 'other')
    await policy.setLocked('inst-1', 'demo', '1.0.0')
    await policy.setLocked('inst-1', 'demo', null)
    await writer.persistCheck('inst-1', 'demo', RECORD, null, revision)
    await writer.persistCheck('inst-1', 'other', RECORD, null, otherRevision)
    expect((await store.read('inst-1')).updates).toEqual({ other: RECORD })
  })

  it('升级同步和卸载痕迹合并保留独立策略和其它插件记录', async () => {
    const store = memoryStore()
    const policy = createPluginUpdatePolicy(store)
    const writer = createCheckStateWriter(store)
    await store.write('inst-1', stateWith({ updates: { demo: RECORD, other: RECORD } }))
    await Promise.all([
      policy.setLocked('inst-1', 'locked', '2.0.0'),
      writer.syncCheckAfterUpgrade('inst-1', 'demo', { version: '1.1.0', at: 'a' }),
      writer.dropCheck('inst-1', 'other'),
      writer.persistCheck('inst-1', 'third', RECORD, null)
    ])
    const state = await store.read('inst-1')
    expect(state.updates).toEqual({ third: RECORD })
    expect(state.published.demo).toEqual({ version: '1.1.0', at: 'a' })
    expect(state.versionLocks.locked?.version).toBe('2.0.0')
  })
})
