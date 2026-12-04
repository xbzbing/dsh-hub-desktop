import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { PluginInfo, PluginOperationSnapshot, PluginVersionCatalog } from '@shared/contracts'
import { createTranslator } from '@shared/i18n'
import { initialCheckState, type PluginCheckState } from '../../lib/plugins-card-state'
import { PluginRow } from './plugins-card-parts'
import PluginOperationPanel from './PluginOperationPanel'
import PluginStopConsent from './PluginStopConsent'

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
function row(
  overrides: Partial<PluginInfo> = {},
  check: PluginCheckState = initialCheckState
): string {
  return renderToStaticMarkup(
    createElement(PluginRow, {
      t,
      plugin: { ...plugin, ...overrides },
      expanded: false,
      onToggle: noop,
      check,
      busy: { upgrading: false, removing: false, toggling: false },
      batchChecking: false,
      policyBusy: false,
      profileBusy: false,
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

describe('plugin stop consent', () => {
  it('uses the standard checkbox style, visible explanation and accessible association', () => {
    const html = renderToStaticMarkup(
      createElement(PluginStopConsent, {
        t,
        checked: false,
        disabled: false,
        onChange: noop,
        testId: 'stop-consent'
      })
    )
    expect(html).toContain('class="check"')
    expect(html).toContain('允许 Hub 在安装前停止此实例')
    expect(html).toContain('停止的是整个 dsh 实例，不只是此插件')
    expect(html).toContain('安装完成后需手动启动')
    expect(html).toContain('请先自行停止')
    expect(html).toContain('aria-describedby=')
    expect(html).not.toContain('checked=""')
    expect(html).not.toContain('plugin-version-prerelease')
  })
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
  const panel = (snapshot: PluginOperationSnapshot): string =>
    renderToStaticMarkup(
      createElement(PluginOperationPanel, {
        t,
        instanceId: 'isolated',
        operationId: operation.operationId,
        operation: snapshot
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
})
