import { describe, expect, it } from 'vitest'
import type { PluginProfileWindowState } from '@shared/contracts'
import {
  checkFailureInterfered,
  checkRejectionWasOccupancy,
  pluginOperationPreempts
} from './plugin-check-window'

const idle = (epoch: number, operationEpoch = epoch): PluginProfileWindowState => ({
  busy: false,
  epoch,
  operationBusy: false,
  operationEpoch
})

describe('pluginOperationPreempts', () => {
  it('stops on an operation window held right now', () => {
    expect(
      pluginOperationPreempts(idle(3), {
        busy: true,
        epoch: 3,
        operationBusy: true,
        operationEpoch: 3
      })
    ).toBe(true)
  })

  it('stops when an operation window was acquired since the batch started, even after it ended', () => {
    expect(pluginOperationPreempts(idle(3), idle(4))).toBe(true)
  })

  it('does not stop for a read-only window or a reservation', () => {
    // 只读预览窗口：epoch 前进，operationEpoch 不变。
    expect(pluginOperationPreempts(idle(3), idle(4, 3))).toBe(false)
    // 预约（队列在这个 profile 上有状态）：同样只动 epoch。
    expect(
      pluginOperationPreempts(idle(3), {
        busy: true,
        epoch: 4,
        operationBusy: false,
        operationEpoch: 3
      })
    ).toBe(false)
  })

  it('does not stop when nothing changed or when the read is unknown', () => {
    expect(pluginOperationPreempts(idle(3), idle(3))).toBe(false)
    expect(pluginOperationPreempts(idle(3), null)).toBe(false)
    expect(pluginOperationPreempts(null, idle(3))).toBe(false)
    // 没有基线时只看当前是否被操作占用。
    expect(
      pluginOperationPreempts(null, {
        busy: true,
        epoch: 1,
        operationBusy: true,
        operationEpoch: 1
      })
    ).toBe(true)
  })
})

describe('checkFailureInterfered', () => {
  it('treats any window acquired since the batch started as interference', () => {
    expect(checkFailureInterfered(idle(3), idle(4))).toBe(true)
    // 只读窗口同样会让主进程拒绝期间的检查。
    expect(checkFailureInterfered(idle(3), idle(4, 3))).toBe(true)
  })

  it('treats a window held right now as interference, including one acquired before the batch', () => {
    expect(
      checkFailureInterfered(idle(3), {
        busy: true,
        epoch: 3,
        operationBusy: false,
        operationEpoch: 3
      })
    ).toBe(true)
  })

  it('is false when nothing changed or when the read is unknown', () => {
    expect(checkFailureInterfered(idle(3), idle(3))).toBe(false)
    expect(checkFailureInterfered(idle(3), null)).toBe(false)
    expect(checkFailureInterfered(null, idle(3))).toBe(false)
  })
})

describe('checkRejectionWasOccupancy', () => {
  it('voids only invalid-state rejections that coincide with a window', () => {
    // 这次检查期间取得过窗口（基线是发起前读到的状态）。
    expect(checkRejectionWasOccupancy({ code: 'invalid-state' }, idle(3), idle(4))).toBe(true)
    // 窗口正被占用。
    expect(
      checkRejectionWasOccupancy({ code: 'invalid-state' }, idle(3), {
        busy: true,
        epoch: 3,
        operationBusy: false,
        operationEpoch: 3
      })
    ).toBe(true)
    // 没有占用：真实的 invalid-state 失败照常记录。
    expect(checkRejectionWasOccupancy({ code: 'invalid-state' }, idle(3), idle(3))).toBe(false)
  })

  it('never voids genuine registry failures', () => {
    for (const code of ['io-error', 'not-found', 'invalid-input']) {
      expect(checkRejectionWasOccupancy({ code }, idle(3), idle(4))).toBe(false)
      expect(
        checkRejectionWasOccupancy({ code }, idle(3), {
          busy: true,
          epoch: 4,
          operationBusy: false,
          operationEpoch: 3
        })
      ).toBe(false)
    }
  })

  it('uses the per-check baseline: a window acquired before this check does not void it', () => {
    // 本批开始时 epoch 10；这次检查发起前已是 12，期间没有新占用。
    expect(checkRejectionWasOccupancy({ code: 'invalid-state' }, idle(12), idle(12))).toBe(false)
  })
})
