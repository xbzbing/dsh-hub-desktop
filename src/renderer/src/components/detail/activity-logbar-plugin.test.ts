import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createTranslator } from '@shared/i18n'
import ActivityLogBar from './ActivityLogBar'

const t = createTranslator('zh')
const noop = (): void => {}
const operation: PluginOperationSnapshot = {
  operationId: 'example-operation',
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
const render = (snapshot: PluginOperationSnapshot, showMore = false, error: string | null = null) =>
  renderToStaticMarkup(
    createElement(ActivityLogBar, {
      t,
      activity: undefined,
      pluginActivity: { instanceId: 'isolated', operations: [snapshot], error },
      showMore,
      setShowMore: noop,
      onCopy: noop,
      onClear: noop
    })
  )

describe('plugin operations in the activity bar', () => {
  it('shows active preparation as a read-only one-line summary without exposing its UUID', () => {
    const html = render(operation)
    expect(html).toContain('detail-logbar')
    expect(html).toContain('plugin-operation-logbar')
    expect(html).toContain('example-plugin@2.0.0 · 准备资源与核验 · registry download')
    expect(html).not.toContain('plugin-operation-cancel')
    expect(html).not.toContain('example-operation')
  })
  it('only the More dialog exposes the full active-operation record', () => {
    const html = render(operation, true)
    expect(html).toContain('example-operation')
    expect(html).toContain('log-more-body')
    expect(html.match(/data-testid="plugin-operation-panel"/g)).toHaveLength(2)
    expect(html).not.toContain('plugin-operation-cancel')
  })
  it('does not offer cancellation after switching starts', () => {
    const html = render({ ...operation, phase: 'installing', canCancel: false })
    expect(html).toContain('安装精确版本')
    expect(html).not.toContain('plugin-operation-cancel')
  })
  it.each(['done', 'error', 'cancelled'] as const)(
    'removes terminal %s operations from the bar',
    (phase) => {
      const html = render({ ...operation, phase, canCancel: false })
      expect(html).not.toContain('plugin-operation-panel')
      expect(html).not.toContain('example-operation')
    }
  )
  it('shows query errors even after the last known operation has ended', () => {
    const html = render(
      { ...operation, phase: 'done', canCancel: false },
      false,
      'query unavailable'
    )
    expect(html).toContain('query unavailable')
    expect(html).toContain('不要重复操作')
  })
  it('keeps executing A in the bar without queue entries or controls in the log dialog', () => {
    const queued = (name: string, queuePosition: number): PluginOperationSnapshot => ({
      ...operation,
      operationId: `queued-${name}`,
      name,
      phase: 'queued',
      queuePosition
    })
    const renderQueue = (showMore: boolean): string =>
      renderToStaticMarkup(
        createElement(ActivityLogBar, {
          t,
          activity: undefined,
          pluginActivity: {
            instanceId: 'isolated',
            operations: [queued('C', 2), operation, queued('B', 1)],
            error: null
          },
          showMore,
          setShowMore: noop,
          onCopy: noop,
          onClear: noop
        })
      )
    const compact = renderQueue(false)
    expect(compact).toContain('example-plugin@2.0.0 · 准备资源与核验')
    expect(compact).not.toContain('plugin-queue-summary')
    expect(compact).not.toContain('查看队列')
    expect(compact).not.toContain('queued-C')
    const full = renderQueue(true)
    expect(full).not.toContain('queued-B')
    expect(full).not.toContain('queued-C')
    expect(full).not.toContain('plugin-queue-controls')
    expect(full).not.toContain('plugin-operation-cancel')
  })
  it('never offers queue cancellation or resume in the log dialog, including paused states', () => {
    for (const code of ['failure', 'quarantined', 'confirmation-changed'] as const) {
      const html = render(
        {
          ...operation,
          phase: 'paused',
          queuePosition: 1,
          pauseReason: { code, message: 'Paused safely' }
        },
        true
      )
      expect(html).not.toContain('plugin-operation-cancel')
      expect(html).not.toContain('plugin-queue-resume')
    }
  })
})
