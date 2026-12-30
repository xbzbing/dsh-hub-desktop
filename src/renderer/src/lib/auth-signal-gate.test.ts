import { describe, expect, it } from 'vitest'
import { createAuthSignalGate } from './auth-signal-gate'

describe('auth-signal-gate', () => {
  it('关闭面板后忽略后续后台信号，显式重新打开后恢复', () => {
    const gate = createAuthSignalGate()
    expect(gate.shouldOpen('i1')).toBe(true)

    gate.dismiss('i1')
    expect(gate.shouldOpen('i1')).toBe(false)
    expect(gate.shouldOpen('i2')).toBe(true)

    gate.clear('i1')
    expect(gate.shouldOpen('i1')).toBe(true)
  })

  it('实例之间互不影响', () => {
    const gate = createAuthSignalGate()
    gate.dismiss('i1')
    expect(gate.shouldOpen('i1')).toBe(false)
    expect(gate.shouldOpen('i2')).toBe(true)
    gate.dismiss('i2')
    gate.clear('i1')
    expect(gate.shouldOpen('i1')).toBe(true)
    expect(gate.shouldOpen('i2')).toBe(false)
  })
})
