import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import {
  createRendererHealth,
  formatChildProcessGone,
  type RendererHealthTarget
} from './renderer-health'

interface FakeTarget extends RendererHealthTarget {
  listeners: Map<string, (...args: unknown[]) => void>
  probe: Mock<() => Promise<unknown>>
  isDestroyed: Mock<() => boolean>
  processId: Mock<() => number>
  on: Mock<(event: string, listener: (...args: unknown[]) => void) => void>
  off: Mock<(event: string) => void>
}

function fakeTarget(): FakeTarget {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  return {
    listeners,
    probe: vi.fn<() => Promise<unknown>>(async () => 0),
    isDestroyed: vi.fn<() => boolean>(() => false),
    processId: vi.fn<() => number>(() => 4321),
    on: vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>(
      (event, listener) => {
        listeners.set(event, listener)
      }
    ),
    off: vi.fn<(event: string) => void>((event) => {
      listeners.delete(event)
    })
  }
}

function output(): { lines: string[]; log: (line: string) => void; warn: (line: string) => void } {
  const lines: string[] = []
  return {
    lines,
    log: (line) => lines.push(line),
    warn: (line) => lines.push(line)
  }
}

describe('createRendererHealth', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('records unresponsive/responsive with duration and samples a hang once', () => {
    const sink = output()
    const capture = vi.fn()
    const health = createRendererHealth({
      log: sink.log,
      warn: sink.warn,
      captureSample: capture,
      now: () => Date.now()
    })
    const target = fakeTarget()
    health.register('inst-1', target)

    target.listeners.get('unresponsive')?.()
    expect(sink.lines).toContain('hang-suspected instance=inst-1 source=event pid=4321')
    expect(capture).toHaveBeenCalledOnce()
    expect(capture).toHaveBeenCalledWith(4321, 'inst-1')

    vi.advanceTimersByTime(1_500)
    target.listeners.get('responsive')?.()
    expect(sink.lines.at(-1)).toBe(
      'recovered instance=inst-1 reason=responsive source=event durationMs=1500 pid=4321'
    )
    // 同一轮里重复的 unresponsive 不能重复抓样本。
    expect(capture).toHaveBeenCalledOnce()
  })

  it('flags a heartbeat hang after consecutive probe timeouts and resets after recovery', async () => {
    const sink = output()
    const capture = vi.fn()
    const health = createRendererHealth({
      log: sink.log,
      warn: sink.warn,
      captureSample: capture,
      now: () => Date.now(),
      heartbeatMs: 2_000,
      probeTimeoutMs: 1_500,
      missesBeforeHang: 2
    })
    const target = fakeTarget()
    target.probe.mockImplementation(() => new Promise(() => undefined))
    health.register('inst-2', target)
    health.setVisible('inst-2', true)

    await vi.advanceTimersByTimeAsync(3_500)
    expect(
      sink.lines.some((line) => line.includes('heartbeat-timeout instance=inst-2 misses=1'))
    ).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(
      sink.lines.some((line) => line.includes('hang-suspected instance=inst-2 source=heartbeat'))
    ).toBe(true)
    expect(capture).toHaveBeenCalledOnce()

    // 同一轮挂起不再重复抓样本。
    await vi.advanceTimersByTimeAsync(6_000)
    expect(capture).toHaveBeenCalledOnce()

    // 恢复后计数清零，下一轮挂起仍可再抓一次。
    target.probe.mockImplementation(async () => 0)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(
      sink.lines.some((line) => line.includes('recovered instance=inst-2 reason=heartbeat'))
    ).toBe(true)
    expect(capture).toHaveBeenCalledOnce()
  })

  it('does not probe a hidden target', async () => {
    const sink = output()
    const health = createRendererHealth({
      log: sink.log,
      warn: sink.warn,
      heartbeatMs: 2_000
    })
    const target = fakeTarget()
    health.register('inst-3', target)
    health.setVisible('inst-3', true)
    health.setVisible('inst-3', false)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(target.probe).not.toHaveBeenCalled()
  })

  it('logs render-process-gone once and stops probing the dead target', async () => {
    const sink = output()
    const health = createRendererHealth({
      log: sink.log,
      warn: sink.warn,
      heartbeatMs: 2_000,
      now: () => Date.now()
    })
    const target = fakeTarget()
    health.register('inst-4', target)
    health.setVisible('inst-4', true)

    target.listeners.get('render-process-gone')?.({}, { reason: 'crashed', exitCode: 9 })
    expect(
      sink.lines.some((line) =>
        line.includes('render-process-gone instance=inst-4 reason=crashed exitCode=9')
      )
    ).toBe(true)

    target.probe.mockClear()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(target.probe).not.toHaveBeenCalled()
  })

  it('detaches listeners when a target is unregistered', () => {
    const sink = output()
    const health = createRendererHealth({ log: sink.log, warn: sink.warn })
    const target = fakeTarget()
    health.register('inst-5', target)
    health.unregister('inst-5')

    expect(target.off).toHaveBeenCalledTimes(3)
    expect(target.listeners.size).toBe(0)
  })
})

describe('formatChildProcessGone', () => {
  it('formats the stable fields without page data', () => {
    expect(
      formatChildProcessGone({
        type: 'GPU',
        reason: 'crashed',
        exitCode: 5,
        serviceName: 'GPU'
      })
    ).toBe('child-process-gone type=GPU reason=crashed exitCode=5 service=GPU')
    expect(formatChildProcessGone(null)).toBe(
      'child-process-gone type=unknown reason=unknown exitCode=unknown'
    )
  })
})
