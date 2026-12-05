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
  it('shows active preparation as a one-line summary with cancellation, without exposing its UUID', () => {
    const html = render(operation)
    expect(html).toContain('detail-logbar')
    expect(html).toContain('plugin-operation-logbar')
    expect(html).toContain('example-plugin@2.0.0 · 准备资源与核验 · registry download')
    expect(html).toContain('plugin-operation-cancel')
    expect(html).not.toContain('example-operation')
  })
  it('only the More dialog exposes the full active-operation record', () => {
    const html = render(operation, true)
    expect(html).toContain('example-operation')
    expect(html).toContain('log-more-body')
    expect(html.match(/data-testid="plugin-operation-panel"/g)).toHaveLength(2)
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
  it('keeps executing A in the compact bar while More lists fixed B/C versions in FIFO order', () => {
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
    expect(compact).toContain('2 项待执行')
    expect(compact).toContain('查看队列')
    expect(compact).not.toContain('queued-C')
    const full = renderQueue(true)
    expect(full.indexOf('第 1 项 · B@2.0.0')).toBeLessThan(full.indexOf('第 2 项 · C@2.0.0'))
    expect(full).toContain('plugin-queue-controls')
  })
  it('offers explicit resume for failure and changed confirmation, never while quarantined', () => {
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
      expect(html).toContain('队列已暂停')
      expect(html).toContain('plugin-operation-cancel')
      // 确认变化的那一项已退出队列，其余项可以显式继续；隔离状态不能绕过。
      expect(html.includes('plugin-queue-resume')).toBe(code !== 'quarantined')
      if (code === 'confirmation-changed') expect(html).toContain('重新确认版本与风险')
      if (code === 'quarantined') expect(html).toContain('不能继续队列')
    }
  })
})
