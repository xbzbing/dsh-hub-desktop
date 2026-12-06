import { Children, isValidElement, type ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginOperationSnapshot, PluginUpgradeQueueApproval } from '@shared/contracts'
import { createTranslator } from '@shared/i18n'
import { queueApprovalCanSubmit } from '../../lib/plugin-upgrade-queue-ui'
import { pluginQueueIntents } from '../../lib/plugin-queue-intents'

const harness = vi.hoisted(() => ({
  current: null as {
    values: unknown[]
    cursor: number
    effect?: () => void | (() => void)
    deps?: readonly unknown[]
    cleanup?: () => void
  } | null,
  preview: vi.fn(),
  enqueue: vi.fn(),
  cancel: vi.fn(),
  operations: vi.fn()
}))
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState: (initial: unknown) => {
      const hooks = harness.current
      if (!hooks) return react.useState(initial)
      const index = hooks.cursor++
      if (!(index in hooks.values))
        hooks.values[index] = typeof initial === 'function' ? initial() : initial
      return [
        hooks.values[index],
        (next: unknown) => {
          hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next
        }
      ]
    },
    useRef: (initial: unknown) => {
      const hooks = harness.current
      if (!hooks) return react.useRef(initial)
      const index = hooks.cursor++
      if (!(index in hooks.values)) hooks.values[index] = { current: initial }
      return hooks.values[index]
    },
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      const hooks = harness.current
      if (!hooks) return react.useEffect(effect, deps)
      if (!hooks.deps || deps.some((value, i) => !Object.is(value, hooks.deps?.[i]))) {
        hooks.deps = deps
        hooks.effect = effect
      }
    }
  }
})
vi.mock('../../store', () => ({ useAppStore: vi.fn() }))

let QueueUpgradeConfirmDialog: (typeof import('./QueueUpgradeConfirmDialog'))['default']
let PluginOperationPanel: (typeof import('./PluginOperationPanel'))['default']
let PluginQueueToolbar: (typeof import('./PluginQueueToolbar'))['default']
beforeAll(async () => {
  vi.stubGlobal('window', { dshHub: {} })
  QueueUpgradeConfirmDialog = (await import('./QueueUpgradeConfirmDialog')).default
  PluginOperationPanel = (await import('./PluginOperationPanel')).default
  PluginQueueToolbar = (await import('./PluginQueueToolbar')).default
})

const t = createTranslator('zh')
const approval: PluginUpgradeQueueApproval = {
  approvalId: 'opaque-B',
  expiresAt: '2026-12-05T12:00:00Z',
  previewSource: 'cached',
  baselineAt: '2026-12-05T10:00:00Z',
  plan: {
    installSpec: 'B@2.0.0',
    input: 'B@2.0.0',
    kind: 'npm',
    packageName: 'B',
    targetVersion: '2.0.0',
    latestVersion: '3.0.0',
    versionSource: 'requested',
    publishedAt: null,
    dshPeer: '^0.2.0',
    dshVersion: '0.2.0',
    compatible: true,
    installedVersion: '1.0.0'
  },
  report: {
    spec: 'B@2.0.0',
    verdict: 'pass',
    checkedAt: '2026-12-05T10:00:00Z',
    durationMs: 1,
    fingerprint: 'sha512-fixed',
    essentialComplete: true,
    partial: false,
    checks: [],
    findings: [],
    facts: {
      source: 'npm',
      registry: 'npmjs',
      publisher: null,
      maintainers: [],
      publishedAt: null,
      firstPublishedAt: null,
      versionCount: null,
      downloads30d: null,
      repositoryUrl: null,
      deprecated: null,
      hasProvenance: false,
      hasRegistrySignature: false,
      unpackedSize: null,
      fileCount: null,
      directDependencies: 0,
      nonRegistryDependencies: [],
      nativeModules: [],
      installScripts: []
    }
  }
}
type ElementProps = Record<string, unknown> & {
  children?: ReactNode
  footer?: ReactNode
  securityPanel?: ReactNode
}
function findProps(
  node: ReactNode,
  match: (props: ElementProps) => boolean
): ElementProps | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ElementProps>(child)) continue
    if (match(child.props)) return child.props
    for (const nested of [child.props.children, child.props.footer, child.props.securityPanel]) {
      const found = findProps(nested, match)
      if (found) return found
    }
  }
  return undefined
}
function field(node: ReactNode, testId: string): ElementProps {
  const props = findProps(
    node,
    (props) => props['data-testid'] === testId || props.testId === testId
  )
  if (!props) throw new Error(`Missing ${testId}`)
  return props
}
function dialog() {
  const state: NonNullable<typeof harness.current> = { values: [], cursor: 0 }
  const onAccepted = vi.fn()
  const onClose = vi.fn()
  const onChanged = vi.fn()
  const render = (queueBusy = true): ReactNode => {
    state.cursor = 0
    harness.current = state
    const node = QueueUpgradeConfirmDialog({
      t,
      instanceId: 'isolated',
      name: 'B',
      version: '2.0.0',
      registry: 'npmjs',
      queueBusy,
      onAccepted,
      onClose,
      onChanged
    })
    harness.current = null
    return node
  }
  const effects = (): void => {
    if (!state.effect) return
    state.cleanup?.()
    state.cleanup = state.effect() || undefined
    state.effect = undefined
  }
  return { render, effects, state, onAccepted, onClose, onChanged }
}
const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}
const click = async (props: ElementProps): Promise<void> => {
  await (props.onClick as () => void | Promise<void>)()
  await flush()
}

beforeEach(() => {
  pluginQueueIntents.release('isolated', 'B')
  harness.preview.mockReset().mockResolvedValue({ ok: true, value: approval })
  harness.enqueue.mockReset().mockResolvedValue({
    ok: true,
    value: {
      operationId: 'B',
      name: 'B',
      targetVersion: '2.0.0',
      phase: 'queued',
      queuePosition: 1
    }
  })
  harness.cancel.mockReset().mockResolvedValue({ ok: true, value: { cancelled: true } })
  harness.operations.mockReset().mockResolvedValue({ ok: true, value: [] })
  vi.stubGlobal('window', {
    dshHub: {
      plugin: {
        previewUpgradeQueueApproval: harness.preview,
        enqueueUpgrade: harness.enqueue,
        cancelOperation: harness.cancel,
        operations: harness.operations
      }
    }
  })
})
afterEach(() => {
  harness.current = null
  vi.unstubAllGlobals()
})

describe('queue approval submit policy', () => {
  it('requires explicit security and compatibility acknowledgement for each exact approval', () => {
    const risky = {
      ...approval,
      plan: { ...approval.plan, compatible: false },
      report: { ...approval.report, verdict: 'warn' as const }
    }
    expect(queueApprovalCanSubmit(risky, false, false)).toBe(false)
    expect(queueApprovalCanSubmit(risky, true, false)).toBe(false)
    expect(queueApprovalCanSubmit(risky, false, true)).toBe(false)
    expect(queueApprovalCanSubmit(risky, true, true)).toBe(true)
    expect(
      queueApprovalCanSubmit(
        { ...approval, plan: { ...approval.plan, compatible: null } },
        true,
        true
      )
    ).toBe(false)
  })
  it('does not override a structural security block even with all acknowledgements', () => {
    const blocked = {
      ...approval,
      report: {
        ...approval.report,
        verdict: 'blocked' as const,
        checks: [
          {
            id: 'integrity' as const,
            level: 'danger' as const,
            code: 'integrity.mismatch',
            params: {},
            findingCodes: []
          }
        ]
      }
    }
    expect(queueApprovalCanSubmit(blocked, true, true)).toBe(false)
  })
})

describe('queued exact-version confirmation', () => {
  it('keeps a rejected cancellation visible on the queue item', async () => {
    const operation: PluginOperationSnapshot = {
      operationId: 'active-A',
      instanceId: 'isolated',
      name: 'A',
      kind: 'upgrade',
      targetVersion: '2.0.0',
      phase: 'queued',
      queuePosition: 1,
      canCancel: true,
      detail: null,
      error: null,
      result: null,
      updatedAt: 'snapshot'
    }
    const state: NonNullable<typeof harness.current> = { values: [], cursor: 0 }
    const onChanged = vi.fn()
    const item = (snapshot: PluginOperationSnapshot): ReactNode => {
      state.cursor = 0
      harness.current = state
      const node = PluginOperationPanel({
        t,
        instanceId: 'isolated',
        operation: snapshot,
        operationId: snapshot.operationId,
        presentation: 'queue',
        onChanged
      })
      harness.current = null
      return node
    }
    harness.cancel.mockResolvedValueOnce({ ok: true, value: { cancelled: false } })
    await click(field(item(operation), 'plugin-operation-cancel'))
    expect(harness.cancel).toHaveBeenCalledExactlyOnceWith('isolated', operation.operationId)
    expect(onChanged).toHaveBeenCalledOnce()
    const switching = { ...operation, phase: 'installing' as const, canCancel: false }
    const after = item(switching)
    expect(
      findProps(after, (props) => props['data-testid'] === 'plugin-operation-cancel')
    ).toBeUndefined()
    expect(JSON.stringify(after)).toContain(t('detail.plugin.operation.cancelRejected'))
  })
  it('opens the queue dialog from the card header without a separate cancel action', () => {
    const operation: PluginOperationSnapshot = {
      operationId: 'queued-A',
      instanceId: 'isolated',
      name: 'A',
      kind: 'upgrade',
      targetVersion: '2.0.0',
      phase: 'queued',
      queuePosition: 1,
      canCancel: true,
      detail: null,
      error: null,
      result: null,
      updatedAt: 'snapshot'
    }
    const state: NonNullable<typeof harness.current> = { values: [], cursor: 0 }
    const render = (operations: PluginOperationSnapshot[]): ReactNode => {
      state.cursor = 0
      harness.current = state
      const node = PluginQueueToolbar({
        t,
        instanceId: 'isolated',
        operations,
        error: null,
        onChanged: vi.fn()
      })
      harness.current = null
      return node
    }
    const header = render([operation])
    expect(findProps(header, (props) => props.presentation === 'control')).toBeUndefined()
    expect(
      findProps(header, (props) => props['data-testid'] === 'plugin-operation-cancel')
    ).toBeUndefined()
    ;(field(header, 'plugin-queue-open').onClick as () => void)()
    const dialog = field(render([operation]), 'plugin-queue-dialog')
    expect(dialog.className).toContain('queue-modal')
    expect(dialog.title).toBe(t('detail.plugin.queue.managerTitle'))
    expect(dialog.footer).toBeDefined()
    expect(findProps(dialog.children, (props) => props.presentation === 'queue')?.operationId).toBe(
      operation.operationId
    )
  })
  it('updates the open confirmation when the queue empties without renewing approval or losing acknowledgements', async () => {
    harness.preview.mockResolvedValue({
      ok: true,
      value: {
        ...approval,
        plan: { ...approval.plan, compatible: false },
        report: { ...approval.report, verdict: 'warn' }
      }
    })
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    const ready = view.render()
    expect(field(ready, 'queue-upgrade-confirm-submit').children).toBe('加入安装队列')
    ;(field(ready, 'queue-upgrade-security-ack').onChange as (event: unknown) => void)({
      target: { checked: true }
    })
    ;(
      findProps(ready, (props) => typeof props.onRiskChange === 'function')!.onRiskChange as (
        accepted: boolean
      ) => void
    )(true)
    const empty = view.render(false)
    expect(field(empty, 'queue-upgrade-confirm-submit').children).toBe('确认安装')
    expect(field(empty, 'queue-upgrade-confirm-submit').disabled).toBe(false)
    expect(field(empty, 'queue-upgrade-security-ack').checked).toBe(true)
    view.effects()
    expect(harness.preview).toHaveBeenCalledOnce()
    const busyAgain = view.render(true)
    expect(field(busyAgain, 'queue-upgrade-confirm-submit').children).toBe('加入安装队列')
    expect(field(busyAgain, 'queue-upgrade-confirm-submit').disabled).toBe(false)
    view.effects()
    expect(harness.preview).toHaveBeenCalledOnce()
    // 实时文案只改变展示，提交仍保留精确授权与同一主进程仲裁入口。
    await click(field(empty, 'queue-upgrade-confirm-submit'))
    expect(harness.enqueue).toHaveBeenCalledExactlyOnceWith(
      'isolated',
      expect.objectContaining({
        approvalId: approval.approvalId,
        securityAcknowledged: true,
        compatibilityAcknowledged: true
      })
    )
  })
  it('enqueues B from a cached approval while A can remain active, reporting acceptance rather than upgrading', async () => {
    const view = dialog()
    const waiting = view.render()
    expect(field(waiting, 'queue-upgrade-confirm-submit').disabled).toBe(true)
    view.effects()
    await flush()
    const ready = view.render()
    expect(field(ready, 'queue-upgrade-baseline').children).toContain('执行前')
    expect(harness.preview).toHaveBeenCalledWith(
      'isolated',
      'B',
      '2.0.0',
      expect.objectContaining({ registry: 'npmjs', requestId: expect.any(String) })
    )
    await click(field(ready, 'queue-upgrade-confirm-submit'))
    expect(harness.enqueue).toHaveBeenCalledExactlyOnceWith(
      'isolated',
      expect.objectContaining({
        approvalId: 'opaque-B',
        operationId: expect.any(String),
        securityAcknowledged: false,
        compatibilityAcknowledged: false
      })
    )
    expect(view.onAccepted).toHaveBeenCalledWith(expect.objectContaining({ phase: 'queued' }))
    expect(view.onClose).toHaveBeenCalledOnce()
    expect(harness.operations).not.toHaveBeenCalled()
  })
  it('cancels preview waiting on close and ignores late approval responses', async () => {
    let resolve!: (value: unknown) => void
    harness.preview.mockReturnValue(
      new Promise((done) => {
        resolve = done
      })
    )
    const view = dialog()
    view.render()
    view.effects()
    view.state.cleanup?.()
    resolve({ ok: true, value: approval })
    await flush()
    expect(harness.cancel).toHaveBeenCalledWith('isolated', expect.any(String))
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(true)
    expect(harness.enqueue).not.toHaveBeenCalled()
  })
  it('invalidates the old approval synchronously when refreshing or changing registry', async () => {
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    const ready = view.render()
    const security = findProps(ready, (props) => typeof props.onRefresh === 'function')!
    ;(security.onRefresh as () => void)()
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(true)
    view.effects()
    await flush()
    const second = view.render()
    ;(field(second, 'queue-upgrade-registry').onChange as (value: string) => void)('npmmirror')
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(true)
    expect(harness.enqueue).not.toHaveBeenCalled()
  })
  it('keeps the current approval when selecting the same registry again', async () => {
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    ;(field(view.render(), 'queue-upgrade-registry').onChange as (value: string) => void)('npmjs')
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(false)
    expect(harness.preview).toHaveBeenCalledOnce()
  })
  it('requires both applicable risk acknowledgements, then clears both for a new approval', async () => {
    harness.preview.mockResolvedValue({
      ok: true,
      value: {
        ...approval,
        plan: { ...approval.plan, compatible: false },
        report: { ...approval.report, verdict: 'warn' }
      }
    })
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    const ready = view.render()
    expect(field(ready, 'queue-upgrade-confirm-submit').disabled).toBe(true)
    ;(field(ready, 'queue-upgrade-security-ack').onChange as (event: unknown) => void)({
      target: { checked: true }
    })
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(true)
    const confirmation = findProps(
      view.render(),
      (props) => typeof props.onRiskChange === 'function'
    )!
    ;(confirmation.onRiskChange as (accepted: boolean) => void)(true)
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(false)
    const security = findProps(view.render(), (props) => typeof props.onRefresh === 'function')!
    ;(security.onRefresh as () => void)()
    view.render()
    view.effects()
    await flush()
    expect(field(view.render(), 'queue-upgrade-security-ack').checked).toBe(false)
    expect(
      findProps(view.render(), (props) => typeof props.onRiskChange === 'function')?.riskAccepted
    ).toBe(false)
    expect(field(view.render(), 'queue-upgrade-confirm-submit').disabled).toBe(true)
  })
  it('uses a new intent only after a definite rejection and explicit new approval, never automatically retrying', async () => {
    harness.enqueue.mockResolvedValueOnce({ ok: false, message: 'Approval changed' })
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    await click(field(view.render(), 'queue-upgrade-confirm-submit'))
    const firstId = harness.enqueue.mock.calls[0]?.[1].operationId
    const rejected = view.render()
    expect(field(rejected, 'queue-upgrade-confirm-submit').disabled).toBe(true)
    const retry = findProps(rejected, (props) => props.children === t('detail.plugin.retryCheck'))!
    await click(retry)
    view.render()
    view.effects()
    await flush()
    await click(field(view.render(), 'queue-upgrade-confirm-submit'))
    expect(harness.enqueue.mock.calls[1]?.[1].operationId).not.toBe(firstId)
    expect(harness.enqueue).toHaveBeenCalledTimes(2)
  })
  it('an uncertain enqueue locks mutation controls and only queries the same intent without resubmitting', async () => {
    harness.enqueue.mockRejectedValueOnce(new Error('Response lost'))
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    await click(field(view.render(), 'queue-upgrade-confirm-submit'))
    const intentId = harness.enqueue.mock.calls[0]?.[1].operationId
    const unknown = view.render()
    expect(field(unknown, 'queue-upgrade-registry').disabled).toBe(true)
    expect(field(view.render(false), 'queue-upgrade-confirm-submit').children).toBe('核对提交结果')
    await click(field(unknown, 'queue-upgrade-confirm-submit'))
    expect(harness.enqueue).toHaveBeenCalledOnce()
    expect(view.onClose).not.toHaveBeenCalled()
    harness.operations.mockResolvedValueOnce({
      ok: true,
      value: [
        {
          operationId: intentId,
          name: 'B',
          targetVersion: '2.0.0',
          phase: 'queued',
          queuePosition: 1
        }
      ]
    })
    await click(field(view.render(), 'queue-upgrade-confirm-submit'))
    expect(view.onAccepted).toHaveBeenCalledOnce()
    expect(view.onClose).toHaveBeenCalledOnce()
    expect(harness.enqueue).toHaveBeenCalledOnce()
  })
  it('allows an uncertain confirmation to close, then reopens only to check the original ID without a new preview', async () => {
    harness.enqueue.mockRejectedValueOnce(new Error('Response lost'))
    const first = dialog()
    first.render()
    first.effects()
    await flush()
    await click(field(first.render(), 'queue-upgrade-confirm-submit'))
    const intentId = harness.enqueue.mock.calls[0]?.[1].operationId
    await click(field(first.render(), 'queue-upgrade-close'))
    expect(first.onClose).toHaveBeenCalledOnce()
    const reopened = dialog()
    reopened.render()
    reopened.effects()
    await flush()
    expect(harness.preview).toHaveBeenCalledOnce()
    expect(field(reopened.render(), 'queue-upgrade-registry').disabled).toBe(true)
    harness.operations.mockResolvedValueOnce({
      ok: true,
      value: [
        {
          operationId: intentId,
          name: 'B',
          targetVersion: '2.0.0',
          phase: 'queued',
          queuePosition: 1
        }
      ]
    })
    await click(field(reopened.render(), 'queue-upgrade-confirm-submit'))
    expect(reopened.onClose).toHaveBeenCalledOnce()
    expect(harness.enqueue).toHaveBeenCalledOnce()
    expect(pluginQueueIntents.get('isolated', 'B')).toBeUndefined()
  })
  it('does not close another confirmation when an enqueue response arrives after unmount', async () => {
    let resolve!: (value: unknown) => void
    harness.enqueue.mockReturnValue(
      new Promise((done) => {
        resolve = done
      })
    )
    const view = dialog()
    view.render()
    view.effects()
    await flush()
    await click(field(view.render(), 'queue-upgrade-confirm-submit'))
    view.state.cleanup?.()
    resolve({ ok: true, value: { name: 'B', phase: 'queued' } })
    await flush()
    expect(view.onClose).not.toHaveBeenCalled()
    expect(view.onAccepted).not.toHaveBeenCalled()
    expect(pluginQueueIntents.get('isolated', 'B')?.state).toBe('accepted')
  })
})
