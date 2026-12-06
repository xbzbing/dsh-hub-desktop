import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createTranslator } from '@shared/i18n'

const snapshots = vi.hoisted(() => ({ operations: [] as PluginOperationSnapshot[] }))

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()
}))
vi.mock('../../store', () => ({
  useAppStore: (selector: (state: object) => unknown) =>
    selector({
      language: 'zh',
      settings: { npmRegistry: '' },
      workspaceConnected: {},
      toast: vi.fn(),
      setPendingOpen: vi.fn(),
      appendActivity: vi.fn(),
      notifyAutoDisabledOnce: vi.fn()
    })
}))
vi.mock('../../lib/use-plugin-operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/use-plugin-operations')>()),
  usePluginOperations: () => ({ operations: snapshots.operations, error: null })
}))

const t = createTranslator('zh')
const operation: PluginOperationSnapshot = {
  operationId: 'isolated-operation',
  instanceId: 'isolated',
  name: 'example-plugin',
  kind: 'upgrade',
  targetVersion: '2.0.0',
  phase: 'preparing',
  canCancel: true,
  detail: 'registry download',
  error: null,
  result: null,
  updatedAt: 'snapshot'
}
let PluginsCard: (typeof import('./PluginsCard'))['default']

beforeAll(async () => {
  vi.stubGlobal('window', { dshHub: {} })
  PluginsCard = (await import('./PluginsCard')).default
})
afterAll(() => vi.unstubAllGlobals())

function card(operations: PluginOperationSnapshot[]): string {
  snapshots.operations = operations
  return renderToStaticMarkup(createElement(PluginsCard, { t, instanceId: 'isolated' }))
}

describe('plugin card operation visibility', () => {
  it.each(['done', 'error', 'cancelled'] as const)(
    'omits terminal %s history without keeping the profile busy',
    (phase) => {
      const html = card([{ ...operation, phase, canCancel: false, error: 'old failure' }])
      expect(html).not.toContain('plugin-operation-panel')
      expect(html).not.toContain('old failure')
      expect(html).not.toMatch(/disabled=""[^>]*data-testid="plugins-install-btn"/)
    }
  )
  it('keeps profile write blocking but does not render preparation logs in the plugin card', () => {
    const html = card([
      { ...operation, operationId: 'old-failed-operation', phase: 'error', canCancel: false },
      operation
    ])
    expect(html).not.toContain('plugin-operation-panel')
    expect(html).not.toContain('registry download')
    expect(html).not.toContain('plugin-operation-cancel')
    expect(html).toContain('安装队列（1）')
    expect(html).toContain('plugin-queue-open')
    expect(html.indexOf('plugin-queue-open')).toBeLessThan(html.indexOf('plugins-refresh-btn'))
    expect(html).not.toContain('old-failed-operation')
    expect(html).toMatch(/disabled=""[^>]*data-testid="plugins-install-btn"/)
  })
  it('does not repeat mutation logs while retaining profile write blocking', () => {
    const html = card([{ ...operation, phase: 'installing', canCancel: false }])
    expect(html).not.toContain('plugin-operation-panel')
    expect(html).not.toContain('安装精确版本')
    expect(html).not.toContain('plugin-operation-cancel')
    expect(html).toMatch(/disabled=""[^>]*data-testid="plugins-install-btn"/)
  })
  it('puts the queue count in the card header and removes it once all operations end', () => {
    const waiting = {
      ...operation,
      operationId: 'queued-B',
      phase: 'queued' as const,
      queuePosition: 1
    }
    expect(card([operation, waiting])).toContain('安装队列（2）')
    expect(card([operation, waiting])).toContain('1 项待执行')
    expect(card([{ ...operation, phase: 'done' }])).not.toContain('plugin-queue-open')
  })
})

describe('plugin row highlight scope', () => {
  it('limits pointer hover to the title row while retaining keyboard-operated row highlighting', () => {
    const css = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8')
    expect(/\.plugin-row:hover\s*[,{]/.test(css)).toBe(false)
    expect(css).toMatch(/\.plugin-row-head:hover\s*\{\s*background: var\(--info-soft\)/)
    expect(css).toMatch(/\.plugin-row:has\(:focus-visible\)\s*\{\s*background: var\(--info-soft\)/)
  })
})
