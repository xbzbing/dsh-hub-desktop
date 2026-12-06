import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PluginOperationSnapshot } from '@shared/contracts'
import { createTranslator } from '@shared/i18n'
import PluginOperationPanel from './PluginOperationPanel'
import PluginUpgradeQueueControls from './PluginUpgradeQueueControls'

const t = createTranslator('zh')

function snapshot(patch: Partial<PluginOperationSnapshot>): PluginOperationSnapshot {
  return {
    operationId: 'queued-A',
    instanceId: 'isolated',
    name: 'demo-plugin',
    kind: 'upgrade',
    targetVersion: '2.0.0',
    phase: 'queued',
    queuePosition: 1,
    canCancel: true,
    detail: null,
    error: null,
    result: null,
    updatedAt: 'snapshot',
    ...patch
  }
}

const paused = snapshot({
  operationId: 'paused-A',
  phase: 'paused',
  pauseReason: { code: 'failure', message: '前一项升级失败，后续已暂停；请核对结果后继续或取消' }
})

const changed = snapshot({
  operationId: 'changed-A',
  phase: 'paused',
  pauseReason: { code: 'confirmation-changed', message: '批准已失效，需重新确认。' }
})

describe('install queue item presentation', () => {
  it('renders a queue card with phase chip, pause reason and collapsed technical details', () => {
    const html = renderToStaticMarkup(
      createElement(PluginOperationPanel, {
        t,
        instanceId: 'isolated',
        operation: changed,
        operationId: changed.operationId,
        presentation: 'queue'
      })
    )
    expect(html).toContain('plugin-queue-item')
    expect(html).toContain('demo-plugin')
    expect(html).toContain('→ 2.0.0')
    expect(html).toContain('queue-chip')
    expect(html).toContain('data-phase="paused"')
    expect(html).toContain('升级队列已暂停')
    expect(html).toContain('plugin-queue-pause-reason')
    expect(html).toContain('批准已失效，需重新确认。')
    expect(html).toContain('确认已变化，请取消此项并重新确认版本与风险。')
    expect(html).toContain('<details')
    expect(html).toContain('技术详情')
    expect(html).toContain('操作 ID')
    expect(html).toContain(changed.operationId)
    expect(html).toContain('plugin-operation-cancel')
    expect(html).toContain('第 1 项')
  })

  it('leaves the queue-wide failure reason to the summary', () => {
    const html = renderToStaticMarkup(
      createElement(PluginOperationPanel, {
        t,
        instanceId: 'isolated',
        operation: paused,
        operationId: paused.operationId,
        presentation: 'queue'
      })
    )
    expect(html).toContain('plugin-queue-item')
    expect(html).not.toContain('plugin-queue-pause-reason')
    expect(html).not.toContain('前一项升级失败')
  })

  it('omits the cancel action once the operation cannot be cancelled', () => {
    const html = renderToStaticMarkup(
      createElement(PluginOperationPanel, {
        t,
        instanceId: 'isolated',
        operation: snapshot({ phase: 'installing', canCancel: false }),
        operationId: 'running-B',
        presentation: 'queue'
      })
    )
    expect(html).toContain('plugin-queue-item')
    expect(html).not.toContain('plugin-operation-cancel')
  })
})

describe('install queue summary presentation', () => {
  it('shows a paused queue with its reason, count and resume action', () => {
    const html = renderToStaticMarkup(
      createElement(PluginUpgradeQueueControls, {
        t,
        instanceId: 'isolated',
        operations: [paused]
      })
    )
    expect(html).toContain('queue-summary is-paused')
    expect(html).toContain('队列已暂停')
    expect(html).toContain('1 项待执行')
    expect(html).toContain('前一项升级失败')
    expect(html).toContain('plugin-queue-resume')
  })

  it('shows a running queue without offering resume', () => {
    const running = snapshot({
      operationId: 'running-A',
      phase: 'preparing',
      queuePosition: null,
      canCancel: true
    })
    const queued = snapshot({ operationId: 'queued-B', phase: 'queued', queuePosition: 2 })
    const html = renderToStaticMarkup(
      createElement(PluginUpgradeQueueControls, {
        t,
        instanceId: 'isolated',
        operations: [running, queued]
      })
    )
    expect(html).toContain('queue-summary is-running')
    expect(html).toContain('正在执行')
    expect(html).toContain('正在执行 demo-plugin@2.0.0，完成后按顺序继续。')
    expect(html).not.toContain('plugin-queue-resume')
  })

  it('renders nothing when only a running operation remains', () => {
    const html = renderToStaticMarkup(
      createElement(PluginUpgradeQueueControls, {
        t,
        instanceId: 'isolated',
        operations: [snapshot({ phase: 'preparing', queuePosition: null })]
      })
    )
    expect(html).toBe('')
  })
})
