import { describe, expect, it } from 'vitest'
import {
  canOfferUpgrade,
  pluginCheckEligibility,
  selectablePluginVersion,
  defaultPluginVersion,
  classifyCheckOutcome,
  filterPluginNames,
  initialCheckState,
  inventorySnapshotNotice,
  orderPluginsForDisplay,
  pluginSourceKey,
  pluginApplyNotice,
  pruneChecks,
  restoreChecks,
  showsIncompatibleWarning,
  showsUnknownCompatibility,
  showsUpToDate,
  type PluginCheckState
} from './plugins-card-state'
import type {
  PluginInfo,
  PluginUpdateCheck,
  PluginVersion,
  PluginVersionCatalog
} from '@shared/contracts'

function check(overrides: Partial<PluginUpdateCheck>): PluginUpdateCheck {
  return {
    name: 'p',
    current: '1.0.0',
    latest: '1.1.0',
    hasUpdate: true,
    compatible: true,
    dshPeer: '>=0.1.7-rc.2',
    dshVersion: '0.1.7-rc.2',
    publishedAt: null,
    ...overrides
  }
}

function done(result: PluginUpdateCheck): PluginCheckState {
  return { status: 'done', result, error: null }
}

describe('version policy and catalog', () => {
  const version: PluginVersion = {
    version: '2.0.0',
    publishedAt: null,
    tags: ['latest'],
    prerelease: false,
    deprecated: null,
    bundle: true,
    compatible: true,
    dshPeer: null
  }
  const catalog: PluginVersionCatalog = {
    name: 'p',
    current: '1.0.0',
    registry: 'npmjs',
    dshVersion: '0.2.0',
    versions: [version],
    omitted: 0,
    recommended: version.version,
    publishedAt: null
  }
  it('禁用插件可查，锁定/来源/忙碌分开统计', () => {
    expect(pluginCheckEligibility({ ...plugin('p', '1.0.0'), enabled: false })).toBe('eligible')
    expect(
      pluginCheckEligibility({
        ...plugin('p', '1.0.0'),
        versionLock: { version: '1.0.0', lockedAt: 'now' }
      })
    ).toBe('locked')
    expect(pluginCheckEligibility({ ...plugin('p', '1.0.0'), updateCheckable: false })).toBe(
      'source'
    )
    expect(pluginCheckEligibility(plugin('p', '1.0.0'), true)).toBe('busy')
  })
  it('缺bundle/未知兼容不可选，不兼容转明确确认', () => {
    expect(selectablePluginVersion({ ...version, bundle: false })).toBe(false)
    expect(selectablePluginVersion({ ...version, compatible: null })).toBe(false)
    expect(selectablePluginVersion({ ...version, compatible: false })).toBe(true)
  })
  it('只默认推荐兼容、未弃用稳定版本', () => {
    expect(defaultPluginVersion(catalog)).toBe('2.0.0')
    for (const overrides of [
      { prerelease: true },
      { deprecated: 'old' },
      { compatible: false },
      { bundle: false }
    ]) {
      expect(
        defaultPluginVersion({ ...catalog, versions: [{ ...version, ...overrides }] })
      ).toBeNull()
    }
  })
  it('锁定遮掉持久化候选及在飞查询', () => {
    const locked = { ...plugin('p', '1.0.0'), versionLock: { version: '1.0.0', lockedAt: 'now' } }
    expect(
      restoreChecks([locked], {
        updates: {},
        checking: ['p'],
        autoDisabled: [],
        lastCheckedAt: null
      })
    ).toEqual({})
  })
})

describe('canOfferUpgrade', () => {
  it('检查完成、有新版且兼容 → true', () => {
    expect(canOfferUpgrade(done(check({ hasUpdate: true, compatible: true })))).toBe(true)
  })
  it('不兼容 → false', () => {
    expect(canOfferUpgrade(done(check({ hasUpdate: true, compatible: false })))).toBe(false)
  })
  it('无新版 → false', () => {
    expect(canOfferUpgrade(done(check({ hasUpdate: false })))).toBe(false)
  })
  it('未检查 → false', () => {
    expect(canOfferUpgrade(initialCheckState)).toBe(false)
  })
})

describe('showsIncompatibleWarning', () => {
  it('有新版但不兼容 → true', () => {
    expect(showsIncompatibleWarning(done(check({ hasUpdate: true, compatible: false })))).toBe(true)
  })
  it('兼容 → false', () => {
    expect(showsIncompatibleWarning(done(check({ hasUpdate: true, compatible: true })))).toBe(false)
  })
})

describe('showsUnknownCompatibility', () => {
  it('不兼容且 dsh 版本未知 → true（无法判定，非确认不兼容）', () => {
    expect(
      showsUnknownCompatibility(
        done(check({ hasUpdate: true, compatible: false, dshVersion: null }))
      )
    ).toBe(true)
  })
  it('不兼容但 dsh 版本已知 → false', () => {
    expect(showsUnknownCompatibility(done(check({ hasUpdate: true, compatible: false })))).toBe(
      false
    )
  })
  it('兼容（即使版本未知）→ false', () => {
    expect(
      showsUnknownCompatibility(
        done(check({ hasUpdate: true, compatible: true, dshVersion: null }))
      )
    ).toBe(false)
  })
})

describe('showsUpToDate', () => {
  it('无新版 → true', () => {
    expect(showsUpToDate(done(check({ hasUpdate: false })))).toBe(true)
  })
  it('有新版 → false', () => {
    expect(showsUpToDate(done(check({ hasUpdate: true })))).toBe(false)
  })
})

describe('pluginSourceKey', () => {
  it('各来源映射', () => {
    expect(pluginSourceKey('npm')).toBe('detail.plugin.source.npm')
    expect(pluginSourceKey('github')).toBe('detail.plugin.source.github')
    expect(pluginSourceKey('file')).toBe('detail.plugin.source.file')
    expect(pluginSourceKey('unknown')).toBe('detail.plugin.source.unknown')
  })
})

describe('pruneChecks', () => {
  const done: PluginCheckState = {
    status: 'done',
    result: {
      name: 'a',
      current: '1.0.0',
      latest: '1.0.0',
      hasUpdate: false,
      compatible: true,
      dshPeer: null,
      dshVersion: null,
      publishedAt: null
    },
    error: null
  }

  it('保留仍在册插件的检查状态，剔除已卸载插件的项', () => {
    const checks = { a: done, b: { ...done }, c: { ...done } }
    const pruned = pruneChecks(checks, ['a', 'c'])
    expect(Object.keys(pruned).sort()).toEqual(['a', 'c'])
    expect(pruned.a).toBe(done)
  })

  it('空在册集合 → 全部剔除', () => {
    expect(pruneChecks({ a: done }, [])).toEqual({})
  })

  it('新装插件不凭空产生检查项（只保留已有）', () => {
    const pruned = pruneChecks({ a: done }, ['a', 'newly-installed'])
    expect(Object.keys(pruned)).toEqual(['a'])
  })
})

/** 最小插件信息（restoreChecks 只用 name 与已装 version）。 */
function plugin(name: string, version: string): PluginInfo {
  return {
    name,
    version,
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
    hasClientSide: false,
    installSource: 'npm',
    updateCheckable: true,
    enabled: true,
    publishedAt: null
  }
}

describe('restoreChecks（由持久化快照恢复标记）', () => {
  it('无快照时全部未检查', () => {
    expect(restoreChecks([plugin('a', '1.0.0')], null)).toEqual({})
  })

  it('记录与已装版本一致且候选更高 → 恢复为「可升级」', () => {
    const restored = restoreChecks([plugin('a', '1.0.0')], {
      lastCheckedAt: '2026-09-29T10:00:00.000Z',
      updates: {
        a: {
          current: '1.0.0',
          latest: '1.2.0',
          compatible: true,
          dshPeer: null,
          dshVersion: '0.2.0-rc.1'
        }
      },
      checking: [],
      autoDisabled: []
    })
    expect(restored.a?.status).toBe('done')
    expect(restored.a?.result).toMatchObject({ current: '1.0.0', latest: '1.2.0', hasUpdate: true })
  })

  it('记录来自更早的已装版本（已升级过）→ 不显示标记', () => {
    const restored = restoreChecks([plugin('a', '1.2.0')], {
      lastCheckedAt: null,
      updates: {
        a: { current: '1.0.0', latest: '1.2.0', compatible: true, dshPeer: null, dshVersion: null }
      },
      checking: [],
      autoDisabled: []
    })
    expect(restored.a).toBeUndefined()
  })

  it('已装版本高于记录中的候选（手动装了更新版）→ 丢弃陈旧标记', () => {
    const restored = restoreChecks([plugin('a', '1.1.17')], {
      lastCheckedAt: null,
      updates: {
        a: {
          current: '1.1.13',
          latest: '1.1.15',
          compatible: false,
          dshPeer: null,
          dshVersion: '0.2.1-alpha.2'
        }
      },
      checking: [],
      autoDisabled: []
    })
    expect(restored.a).toBeUndefined()
  })

  it('在飞检查 → 恢复为「检查中…」，优先于持久化记录', () => {
    const restored = restoreChecks([plugin('a', '1.0.0')], {
      lastCheckedAt: null,
      updates: {
        a: { current: '1.0.0', latest: '1.2.0', compatible: true, dshPeer: null, dshVersion: null }
      },
      checking: ['a'],
      autoDisabled: []
    })
    expect(restored.a).toEqual({ status: 'checking', result: null, error: null })
  })

  it('不查 npm 的插件：历史遗留记录也不恢复标记', () => {
    const local: PluginInfo = {
      ...plugin('a', '0.1.99'),
      installSource: 'file',
      updateCheckable: false
    }
    const restored = restoreChecks([local], {
      lastCheckedAt: null,
      updates: {
        a: { current: '0.1.99', latest: '0.2.0', compatible: true, dshPeer: null, dshVersion: null }
      },
      checking: ['a'],
      autoDisabled: []
    })
    expect(restored).toEqual({})
  })

  it('快照里有但列表已无的插件被忽略', () => {
    const restored = restoreChecks([plugin('b', '1.0.0')], {
      lastCheckedAt: null,
      updates: {
        a: { current: '1.0.0', latest: '9.9.9', compatible: true, dshPeer: null, dshVersion: null }
      },
      checking: [],
      autoDisabled: []
    })
    expect(restored).toEqual({})
  })
})

describe('pluginApplyNotice（改动后的提示方案）', () => {
  it('实例未运行 → 已保存，下次启动生效（没有可重启的 Host）', () => {
    expect(pluginApplyNotice({ running: false, application: 'applied' })).toBe('saved')
    expect(pluginApplyNotice({ running: false, application: 'restart-required' })).toBe('saved')
  })

  it('运行中 + applied（HMR 可用，含替换/升级已装包）→ 已即时生效', () => {
    expect(pluginApplyNotice({ running: true, application: 'applied' })).toBe('applied')
  })

  it('运行中 + 官方 restart-required → 提示重启而不自行停机', () => {
    expect(pluginApplyNotice({ running: true, application: 'restart-required' })).toBe(
      'restart-required'
    )
  })

  it.each([true, false])('overridden 不误报已生效或通过重启解决，running=%s', (running) => {
    expect(pluginApplyNotice({ running, application: 'overridden' })).toBe('overridden')
  })
})

describe('classifyCheckOutcome（检查结果的信息栏归类）', () => {
  it('有新版且兼容 → update', () => {
    expect(classifyCheckOutcome(check({ hasUpdate: true, compatible: true }))).toBe('update')
  })

  it('有新版但不兼容 → incompatible（异常信息）', () => {
    expect(classifyCheckOutcome(check({ hasUpdate: true, compatible: false }))).toBe('incompatible')
  })

  it('不兼容且 dsh 版本未知 → incompatible（无法判定也记异常）', () => {
    expect(
      classifyCheckOutcome(check({ hasUpdate: true, compatible: false, dshVersion: null }))
    ).toBe('incompatible')
  })

  it('无新版 → none（已最新不写信息栏）', () => {
    expect(classifyCheckOutcome(check({ hasUpdate: false }))).toBe('none')
  })

  it('没有结果 → none', () => {
    expect(classifyCheckOutcome(null)).toBe('none')
  })
})

describe('filterPluginNames（按名称/包名过滤）', () => {
  const list = [
    plugin('@xbzbing/dsh-git-panel', '1.14.4'),
    { ...plugin('dsh-free-search', '0.9.54'), title: '自由搜索' },
    plugin('dsh-im-wechat', '0.4.1')
  ]

  it('空白关键词返回原数组（同一引用，不产生新列表）', () => {
    expect(filterPluginNames(list, '   ')).toBe(list)
  })

  it('匹配包名，大小写不敏感', () => {
    expect(filterPluginNames(list, 'GIT-PANEL').map((item) => item.name)).toEqual([
      '@xbzbing/dsh-git-panel'
    ])
    expect(filterPluginNames(list, 'dsh-im').map((item) => item.name)).toEqual(['dsh-im-wechat'])
  })

  it('匹配本地化名称', () => {
    expect(filterPluginNames(list, '自由').map((item) => item.name)).toEqual(['dsh-free-search'])
  })

  it('无命中返回空数组', () => {
    expect(filterPluginNames(list, '不存在的插件')).toEqual([])
  })
})

describe('orderPluginsForDisplay（已禁用插件沉到末尾）', () => {
  const list = [
    { ...plugin('dsh-alpha', '1.0.0'), enabled: false },
    plugin('dsh-beta', '1.0.0'),
    { ...plugin('dsh-gamma', '1.0.0'), enabled: null },
    { ...plugin('dsh-delta', '1.0.0'), enabled: false }
  ]

  it('已禁用项移到末尾，其余保持主进程给出的顺序', () => {
    expect(orderPluginsForDisplay(list).map((item) => item.name)).toEqual([
      'dsh-beta',
      'dsh-gamma',
      'dsh-alpha',
      'dsh-delta'
    ])
  })

  it('分组是稳定的：两组内部都不重排', () => {
    const ordered = orderPluginsForDisplay([
      plugin('dsh-b', '1.0.0'),
      { ...plugin('dsh-a', '1.0.0'), enabled: false },
      plugin('dsh-c', '1.0.0'),
      { ...plugin('dsh-z', '1.0.0'), enabled: false }
    ])
    expect(ordered.map((item) => item.name)).toEqual(['dsh-b', 'dsh-c', 'dsh-a', 'dsh-z'])
  })

  it('enabled 为 null（无 host 半、无法单独禁用）与已启用同组，不沉底', () => {
    const ordered = orderPluginsForDisplay([
      { ...plugin('dsh-a', '1.0.0'), enabled: null },
      { ...plugin('dsh-b', '1.0.0'), enabled: false },
      { ...plugin('dsh-c', '1.0.0'), enabled: null }
    ])
    expect(ordered.map((item) => item.name)).toEqual(['dsh-a', 'dsh-c', 'dsh-b'])
  })

  it('没有已禁用项或列表为空时返回原数组引用（不产生新列表）', () => {
    const all = [plugin('dsh-b', '1.0.0'), { ...plugin('dsh-a', '1.0.0'), enabled: null }]
    expect(orderPluginsForDisplay(all)).toBe(all)
    const empty: PluginInfo[] = []
    expect(orderPluginsForDisplay(empty)).toBe(empty)
  })

  it('与过滤组合：命中项里已禁用的仍在末尾', () => {
    expect(
      orderPluginsForDisplay(filterPluginNames(list, 'dsh-')).map((item) => item.name)
    ).toEqual(['dsh-beta', 'dsh-gamma', 'dsh-alpha', 'dsh-delta'])
  })
})

describe('inventorySnapshotNotice（稳定清单快照的提示时机）', () => {
  it('忙碌期首次拿到快照时提示一次，同一段快照刷新不再重复', () => {
    const first = inventorySnapshotNotice({
      snapshotAt: '2026-12-07T03:17:48.000Z',
      notified: false
    })
    expect(first).toEqual({ notify: true, notified: true })
    expect(
      inventorySnapshotNotice({ snapshotAt: '2026-12-07T03:17:48.000Z', notified: first.notified })
    ).toEqual({ notify: false, notified: true })
  })

  it('拿到新清单后复位，下次再出现快照时重新提示', () => {
    const fresh = inventorySnapshotNotice({ snapshotAt: undefined, notified: true })
    expect(fresh).toEqual({ notify: false, notified: false })
    expect(
      inventorySnapshotNotice({ snapshotAt: '2026-12-07T04:00:00.000Z', notified: false })
    ).toEqual({ notify: true, notified: true })
  })
})
