import { Children, createElement, isValidElement, type ReactNode } from 'react'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type {
  PluginInfo,
  PluginInstallPlan,
  PluginOperationSnapshot,
  PluginPackageInfo,
  PluginUpdateCheck,
  PluginVersionCatalog
} from '@shared/contracts'
import { createTranslator } from '@shared/i18n'
import { initialCheckState, type PluginCheckState } from '../../lib/plugins-card-state'
import { PluginRow } from './plugins-card-parts'
import PluginOperationPanel from './PluginOperationPanel'
import type { InstallConfirmPanelProps } from './InstallConfirmPanel'

const confirmation = vi.hoisted(() => ({
  packageInfo: vi.fn(),
  hooks: null as {
    values: unknown[]
    cursor: number
    deps?: readonly unknown[]
    effect?: () => void | (() => void)
    cleanup?: () => void
  } | null
}))

// The node test runner has no DOM; retain this component's state and run its fetch effect.
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState: (initial: unknown) => {
      const hooks = confirmation.hooks
      if (!hooks) return react.useState(initial)
      const index = hooks.cursor++
      if (!(index in hooks.values)) {
        hooks.values[index] = typeof initial === 'function' ? initial() : initial
      }
      return [
        hooks.values[index],
        (next: unknown) => {
          hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next
        }
      ]
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const hooks = confirmation.hooks
      if (!hooks) return react.useEffect(effect, deps)
      if (
        !deps ||
        !hooks.deps ||
        deps.some((value, index) => !Object.is(value, hooks.deps?.[index]))
      ) {
        hooks.deps = deps
        hooks.effect = effect
      }
    }
  }
})

vi.mock('../../store', () => ({
  useAppStore: (selector: (state: { settings: { npmRegistry: string } }) => unknown) =>
    selector({ settings: { npmRegistry: 'https://registry.npmjs.org' } })
}))

const t = createTranslator('zh')
const plugin: PluginInfo = {
  name: 'example-plugin',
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
  hasClientSide: false,
  installSource: 'npm',
  updateCheckable: true,
  enabled: true,
  publishedAt: null
}
const noop = (): void => {}
const update: PluginUpdateCheck = {
  name: plugin.name,
  current: '1.0.0',
  latest: '2.0.0',
  hasUpdate: true,
  compatible: true,
  dshPeer: null,
  dshVersion: '0.2.0',
  publishedAt: null
}
function row(
  overrides: Partial<PluginInfo> = {},
  check: PluginCheckState = initialCheckState,
  busy: { profileBusy?: boolean; policyBusy?: boolean; batchChecking?: boolean } = {}
): string {
  return renderToStaticMarkup(
    createElement(PluginRow, {
      t,
      plugin: { ...plugin, ...overrides },
      expanded: false,
      onToggle: noop,
      check,
      busy: { upgrading: false, removing: false, toggling: false },
      batchChecking: busy.batchChecking ?? false,
      policyBusy: busy.policyBusy ?? false,
      profileBusy: busy.profileBusy ?? false,
      onVersionLock: noop,
      onCheck: noop,
      onSelectVersion: noop,
      onToggleEnabled: noop,
      onRemove: noop,
      onOpenLink: noop
    })
  )
}

describe('plugin update row', () => {
  it('combines the newer-version count with a single accessible selection action', () => {
    const html = row({}, { status: 'done', error: null, result: update })
    expect(html).toContain('plugin-version-count')
    expect(html).toContain('aria-label="选择版本 · 1 个较新版本"')
    expect(html).toContain('不会立即安装')
    expect(html).not.toContain('plugin-uptodate-example-plugin')
    expect(html).not.toMatch(/class="badge">1 个较新版本/)
    expect(html).toMatch(/data-testid="plugin-upgrade-example-plugin"[^>]*aria-describedby=/)
  })
  it('keeps a compact icon-only version lock with a full explanation', () => {
    const html = row()
    expect(html).toMatch(/class="[^"]*plugin-version-lock-btn/)
    expect(html).toContain('aria-label="锁定版本"')
    expect(html).toContain('Hub 将跳过此插件的检查与更新')
    expect(html).toMatch(/data-testid="plugin-version-lock-example-plugin"[^>]*><svg/)
    expect(html).not.toMatch(/tabindex="0"[^>]*><button/)
  })
  it('shows no updates as a quiet single-line state rather than a separate checkmark', () => {
    const html = row(
      {},
      {
        status: 'done',
        error: null,
        result: { ...update, hasUpdate: false, latest: '1.0.0' }
      }
    )
    expect(html).toContain('plugin-update-status')
    expect(html).toContain('>无更新</span>')
    expect(html).toContain('本次检查未发现较新版本')
    expect(html).not.toContain('暂无稳定更新')
    expect(html).not.toContain('plugin-upgrade-example-plugin')
  })
  it('explains why selection and locking are disabled during profile writes', () => {
    const html = row({}, { status: 'done', error: null, result: update }, { profileBusy: true })
    expect(html).toMatch(/disabled=""[^>]*data-testid="plugin-upgrade-example-plugin"/)
    expect(html).toMatch(/disabled=""[^>]*data-testid="plugin-version-lock-example-plugin"/)
    expect(html.match(/此 profile 正在执行插件操作/g)?.length).toBeGreaterThanOrEqual(3)
  })
  it('keeps checks disabled during writes and moves the repeated row warning into the button tooltip', () => {
    const html = row({}, initialCheckState, { profileBusy: true })
    expect(html).not.toMatch(/class="meta plugin-status-inline">此 profile 正在执行插件操作/)
    expect(html).toMatch(/disabled=""[^>]*data-testid="plugin-check-example-plugin"/)
    const tooltipId = html.match(
      /data-testid="plugin-check-example-plugin"[^>]*aria-describedby="([^"]+)"/
    )?.[1]
    expect(tooltipId).toBeDefined()
    expect(html).toContain(`id="${tooltipId}" role="tooltip">此 profile 正在执行插件操作`)
    expect(html).not.toContain('title="此 profile 正在执行插件操作"')
  })
  it('keeps batch-check and policy-saving reasons available in check button tooltips', () => {
    for (const [busy, text] of [
      [{ batchChecking: true }, t('detail.plugin.checkLocked')],
      [{ policyBusy: true }, t('detail.plugin.lockSaving')]
    ] as const) {
      const html = row({}, initialCheckState, busy)
      expect(html).toMatch(/disabled=""[^>]*data-testid="plugin-check-example-plugin"/)
      const tooltipId = html.match(
        /data-testid="plugin-check-example-plugin"[^>]*aria-describedby="([^"]+)"/
      )?.[1]
      expect(tooltipId).toBeDefined()
      expect(html).toContain(`id="${tooltipId}" role="tooltip">${text}`)
    }
  })
  it('disabled plugins keep a real check button; buttons share btn-sm sizing', () => {
    const html = row({ enabled: false })
    expect(html).toContain('plugin-row--disabled')
    expect(html).toMatch(
      /class="btn btn-secondary btn-sm plugin-check-btn"[^>]*data-testid="plugin-check-example-plugin"/
    )
    expect(html).toContain('未检查')
    expect(html).toContain('锁定版本')
    expect(html).not.toMatch(/plugin-check-btn[^>]*disabled/)
  })
  it('locked rows suppress checks and stale version candidates', () => {
    const html = row(
      { versionLock: { version: '1.0.0', lockedAt: 'saved' } },
      {
        status: 'done',
        error: null,
        result: {
          name: plugin.name,
          current: '1.0.0',
          latest: '2.0.0',
          hasUpdate: true,
          compatible: true,
          dshPeer: null,
          dshVersion: '0.2.0',
          publishedAt: null
        }
      }
    )
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('已锁定 1.0.0')
    expect(html).toContain('解除锁定')
    expect(html).not.toContain('plugin-check-example-plugin')
    expect(html).not.toContain('选择版本')
  })
  it('local sources show an explanatory block, not a grey check button', () => {
    const html = row({ installSource: 'file', updateCheckable: false })
    expect(html).toContain('本地维护')
    expect(html).toContain('plugin-source-state')
    expect(html).not.toContain('plugin-check-example-plugin')
  })
  it('queued and failed checks have distinct readable states', () => {
    expect(row({}, { status: 'queued', error: null, result: null })).toContain('排队中…')
    const error = row({}, { status: 'error', error: 'registry offline', result: null })
    expect(error).toContain('registry offline')
    expect(error).toContain('重试检查')
  })
})

describe('plugin confirmation without instance stop consent', () => {
  it.each(['InstallPluginDialog.tsx', 'UpgradeConfirmDialog.tsx'])(
    '%s does not gate submission on stopping the instance and retains safety checks',
    (file) => {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source).not.toContain('PluginStopConsent')
      expect(source).not.toContain('allowStopInstance')
      expect(source).not.toContain('instanceRunning')
      expect(source).toContain('securityChecking || securityBlockedNow')
      expect(source).toContain('compatible === false && !riskAccepted')
    }
  )
})

describe('version selection', () => {
  it('uses native radios, defaults to stable recommended, rejects unknown/bundleless versions', async () => {
    vi.stubGlobal('window', { dshHub: {} })
    const { default: PluginVersionDialog } = await import('./PluginVersionDialog')
    const base = {
      publishedAt: null,
      tags: [],
      prerelease: false,
      deprecated: null,
      bundle: true,
      compatible: true,
      dshPeer: null
    }
    const catalog: PluginVersionCatalog = {
      name: plugin.name,
      current: '1.0.0',
      registry: 'npmjs',
      dshVersion: '0.2.0',
      omitted: 5,
      recommended: '1.5.0',
      publishedAt: null,
      versions: [
        { ...base, version: '3.0.0-rc.1', prerelease: true },
        { ...base, version: '2.0.0', compatible: null },
        { ...base, version: '1.8.0', bundle: false },
        { ...base, version: '1.5.0' }
      ]
    }
    const html = renderToStaticMarkup(
      createElement(PluginVersionDialog, {
        t,
        instanceId: 'isolated',
        plugin,
        catalog,
        onClose: noop,
        onSelect: noop
      })
    )
    expect(html).toMatch(/type="radio"[^>]*checked=""[^>]*value="1.5.0"/)
    expect(html).toMatch(/type="radio"[^>]*disabled=""[^>]*value="2.0.0"/)
    expect(html).toMatch(/type="radio"[^>]*disabled=""[^>]*value="1.8.0"/)
    expect(html).not.toContain('value="3.0.0-rc.1"')
    expect(html).toContain('另有预发布版本')
    expect(html).toContain('另省略 5 个版本')
    vi.unstubAllGlobals()
  })
})

describe('upgrade confirmation density', () => {
  const plan: PluginInstallPlan = {
    input: 'example-plugin@2.0.0',
    installSpec: 'example-plugin@2.0.0',
    kind: 'npm',
    packageName: 'example-plugin',
    targetVersion: '2.0.0',
    latestVersion: '2.0.0',
    versionSource: 'requested',
    publishedAt: null,
    dshPeer: '>=0.2.0',
    dshVersion: '0.2.0',
    compatible: false,
    installedVersion: '1.0.0'
  }
  const props: InstallConfirmPanelProps = {
    t,
    instanceId: 'isolated',
    plan,
    mode: 'upgrade',
    riskAccepted: false,
    onRiskChange: noop
  }
  const info = (text: string | null): { ok: true; value: PluginPackageInfo } => ({
    ok: true,
    value: {
      downloads: null,
      releaseNotes: { text, source: 'changelog', pageUrl: null, truncated: false }
    }
  })
  const deferredInfo = () => {
    let resolve!: (result: ReturnType<typeof info>) => void
    const promise = new Promise<ReturnType<typeof info>>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }
  async function withConfirmation(
    run: (
      render: (overrides?: Partial<InstallConfirmPanelProps>) => {
        html: string
        toggle: () => void
      }
    ) => Promise<void>
  ): Promise<void> {
    vi.stubGlobal('window', { dshHub: { plugin: { packageInfo: confirmation.packageInfo } } })
    const { default: InstallConfirmPanel } = await import('./InstallConfirmPanel')
    const hooks: NonNullable<typeof confirmation.hooks> = { values: [], cursor: 0 }
    try {
      await run((overrides = {}) => {
        hooks.cursor = 0
        confirmation.hooks = hooks
        let tree: ReturnType<typeof InstallConfirmPanel>
        try {
          tree = InstallConfirmPanel({ ...props, ...overrides })
        } finally {
          confirmation.hooks = null
        }
        if (hooks.effect) {
          hooks.cleanup?.()
          hooks.cleanup = hooks.effect() ?? undefined
          hooks.effect = undefined
        }
        const children = isValidElement<{ children: ReactNode }>(tree)
          ? Children.toArray(tree.props.children)
          : []
        const toggle = children.find(
          (child) =>
            isValidElement<{ testId?: string }>(child) &&
            child.props.testId === 'install-confirm-notes-toggle'
        )
        return {
          html: renderToStaticMarkup(tree),
          toggle: () => {
            if (!isValidElement<{ onToggle: () => void }>(toggle)) {
              throw new Error('Upgrade release notes toggle is required')
            }
            toggle.props.onToggle()
          }
        }
      })
    } finally {
      confirmation.hooks = null
      hooks.cleanup?.()
      confirmation.packageInfo.mockReset()
      vi.unstubAllGlobals()
    }
  }
  it('collapses upgrades before notes arrive, while keeping version and compatibility visible', async () => {
    vi.stubGlobal('window', { dshHub: { plugin: { packageInfo: confirmation.packageInfo } } })
    try {
      const { default: InstallConfirmPanel } = await import('./InstallConfirmPanel')
      const render = (mode: 'install' | 'upgrade'): string =>
        renderToStaticMarkup(createElement(InstallConfirmPanel, { ...props, mode }))
      const upgrade = render('upgrade')
      expect(upgrade).toMatch(
        /aria-expanded="false"[^>]*data-testid="install-confirm-notes-toggle"/
      )
      expect(upgrade).not.toContain('未找到该版本的更新说明')
      expect(upgrade).toContain('install-confirm-name')
      expect(upgrade).toContain('install-confirm-version')
      expect(upgrade).toContain('install-confirm-compat')
      expect(upgrade).toContain('install-confirm-risk')
      expect(render('install')).toContain('未找到该版本的更新说明')
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it.each(['install', 'upgrade'] as const)(
    'opens %s notes when the async body arrives',
    async (mode) => {
      const pending = deferredInfo()
      confirmation.packageInfo.mockReturnValue(pending.promise)
      await withConfirmation(async (render) => {
        const initial = render({ mode })
        expect(initial.html).not.toContain('install-confirm-notes"')
        expect(confirmation.packageInfo).toHaveBeenCalledWith('isolated', 'example-plugin', '2.0.0')
        pending.resolve(info('## Release notes\n\nAsync body is ready.'))
        await pending.promise
        const ready = render({ mode }).html
        expect(ready).toContain('data-testid="install-confirm-notes"')
        expect(ready).toContain('Async body is ready.')
        if (mode === 'upgrade') {
          expect(ready).toMatch(
            /aria-expanded="true"[^>]*data-testid="install-confirm-notes-toggle"/
          )
        }
      })
    }
  )
  it.each([null, '', ' \n '])(
    'keeps upgrade notes collapsed for an empty body (%j)',
    async (text) => {
      const pending = deferredInfo()
      confirmation.packageInfo.mockReturnValue(pending.promise)
      await withConfirmation(async (render) => {
        render()
        pending.resolve(info(text))
        await pending.promise
        expect(render().html).toMatch(
          /aria-expanded="false"[^>]*data-testid="install-confirm-notes-toggle"/
        )
      })
    }
  )
  it('preserves manual collapse through body arrival and a later fetch', async () => {
    const first = deferredInfo()
    const refresh = deferredInfo()
    confirmation.packageInfo.mockReturnValueOnce(first.promise).mockReturnValueOnce(refresh.promise)
    await withConfirmation(async (render) => {
      render().toggle()
      render().toggle()
      first.resolve(info('Initial body'))
      await first.promise
      expect(render().html).toMatch(
        /aria-expanded="false"[^>]*data-testid="install-confirm-notes-toggle"/
      )
      render({ instanceId: 'refreshed' })
      refresh.resolve(info('Refreshed body'))
      await refresh.promise
      const collapsed = render({ instanceId: 'refreshed' }).html
      expect(collapsed).toMatch(
        /aria-expanded="false"[^>]*data-testid="install-confirm-notes-toggle"/
      )
      expect(collapsed).not.toContain('Refreshed body')
    })
  })
  it('preserves manual expansion even when an async response has no notes', async () => {
    const pending = deferredInfo()
    confirmation.packageInfo.mockReturnValue(pending.promise)
    await withConfirmation(async (render) => {
      render().toggle()
      expect(render().html).toContain(t('detail.plugin.releaseNotesLoading'))
      pending.resolve(info(null))
      await pending.promise
      const expanded = render().html
      expect(expanded).toMatch(
        /aria-expanded="true"[^>]*data-testid="install-confirm-notes-toggle"/
      )
      expect(expanded).toContain('未找到该版本的更新说明')
    })
  })
})

describe('operation feedback', () => {
  const operation: PluginOperationSnapshot = {
    operationId: 'operation-uuid',
    instanceId: 'isolated',
    name: plugin.name,
    kind: 'upgrade',
    targetVersion: '2.0.0',
    phase: 'preparing',
    canCancel: true,
    detail: 'registry download',
    error: null,
    result: null,
    updatedAt: 'snapshot'
  }
  const panel = (snapshot: PluginOperationSnapshot, compact = false): string =>
    renderToStaticMarkup(
      createElement(PluginOperationPanel, {
        t,
        instanceId: 'isolated',
        operationId: operation.operationId,
        operation: snapshot,
        presentation: compact ? 'compact' : 'detail'
      })
    )
  it('only real cancellable preparation exposes cancellation', () => {
    expect(panel(operation)).toContain('取消准备')
    const switching = panel({ ...operation, phase: 'installing', canCancel: false })
    expect(switching).toContain('安装精确版本')
    expect(switching).toContain('operation-uuid')
    expect(switching).not.toContain('plugin-operation-cancel')
  })
  it('recovery failures remain explicit', () => {
    const html = panel({
      ...operation,
      phase: 'error',
      canCancel: false,
      error: 'rollback failed: verify profile'
    })
    expect(html).toContain('rollback failed: verify profile')
    expect(html).toContain('请核对结果')
    expect(html).not.toContain('操作完成')
  })
  it('compact feedback keeps the real phase and cancellation without repeating operation logs', () => {
    const html = panel(operation, true)
    expect(html).toContain('准备资源与核验')
    expect(html).toContain('取消准备')
    expect(html).toContain('plugin-operation-status')
    expect(html).not.toContain('operation-uuid')
    expect(html).not.toContain('registry download')
    // data-operation-* 只供测试定位，不渲染成可见文本；摘要只保留阶段。
    expect(html).not.toContain('>example-plugin<')
    expect(html).not.toContain('>2.0.0<')
    expect(html).not.toMatch(/<span[^>]*>example-plugin/)
    const failed = panel(
      { ...operation, phase: 'error', canCancel: false, error: 'verbose executor output' },
      true
    )
    expect(failed).toContain('请核对结果')
    expect(failed).not.toContain('verbose executor output')
    expect(failed).not.toContain('plugin-operation-cancel')
  })
  it('compact feedback does not hide operation-query errors', () => {
    const html = renderToStaticMarkup(
      createElement(PluginOperationPanel, {
        t,
        instanceId: 'isolated',
        operationId: operation.operationId,
        operation: null,
        error: 'query unavailable',
        presentation: 'compact'
      })
    )
    expect(html).toContain('query unavailable')
    expect(html).toContain('不要重复操作')
    expect(html).not.toContain('operation-uuid')
  })
  it('removes the compact panel bottom offset only inside the upgrade footer', () => {
    const css = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8')
    expect(css).toMatch(
      /\.modal-upgrade \.modal-foot-copy > \.plugin-operation-status\s*\{\s*margin-bottom: 0;\s*\}/
    )
  })
})
