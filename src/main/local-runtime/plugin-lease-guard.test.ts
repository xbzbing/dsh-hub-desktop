import { afterEach, describe, expect, it, vi } from 'vitest'
import { rejectPluginLease, type PluginLeaseReason } from './plugin-lease-guard'
import { configurePluginMessages } from './plugin-messages'

afterEach(() => {
  configurePluginMessages(() => 'zh')
  vi.restoreAllMocks()
})

/** 每类原因必须自带一句能指向具体证据的解释，不能退化成同一句话。 */
const REASON_TEXTS: ReadonlyArray<readonly [PluginLeaseReason, string]> = [
  ['notRunning', '实例尚未进入运行中状态'],
  ['notReady', '运行条目尚未就绪或正在停止'],
  ['external', '实例由外部 dsh 接管，或缺少 Hub 可核对的运行条目'],
  ['child', '本次启动的子进程已退出或无法确认'],
  ['entry', '启动入口与 Hub 记录的运行证据不一致'],
  ['busy', '同一 profile 还有进行中的启动、运行时升级或其它运行实例'],
  ['record', '实例记录或 profile 归属已变更'],
  ['lease', '运行态租约已被替换']
]

describe('运行态租约拒绝文案', () => {
  it('每类原因都保留通用结论并补上该类证据', () => {
    const messages = new Set<string>()
    for (const [reason, phrase] of REASON_TEXTS) {
      const error = rejectPluginLease({ reason, check: `check-${reason}`, instanceId: 'i-1' })
      expect(error.code).toBe('invalid-state')
      expect(error.message).toContain('无法确认实例的运行状态')
      expect(error.message).toContain(phrase)
      messages.add(error.message)
    }
    expect(messages.size).toBe(REASON_TEXTS.length)
  })

  it('版本不一致把运行中与入口两侧版本都写进文案', () => {
    const error = rejectPluginLease({
      reason: 'versionMismatch',
      check: 'live-version-mismatch',
      instanceId: 'i-1',
      params: { running: '0.3.0-alpha.1', entry: '0.3.0-rc.1' }
    })
    expect(error.message).toContain('运行中的 dsh 0.3.0-alpha.1')
    expect(error.message).toContain('入口 0.3.0-rc.1 不一致')
  })

  it('精确判定项与证据只进日志，不进 IPC 文案', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = rejectPluginLease({
      reason: 'notReady',
      check: 'entry-not-ready',
      instanceId: 'i-2',
      evidence: { ready: false, pid: 42 }
    })
    expect(error.message).not.toContain('entry-not-ready')
    expect(error.message).not.toContain('42')
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]).toEqual([
      '[plugin-lease] rejected check=%s instance=%s evidence=%o',
      'entry-not-ready',
      'i-2',
      { ready: false, pid: 42 }
    ])
  })

  it('包装/执行器层缺少实例标识时用 profile 作为证据', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = rejectPluginLease({
      reason: 'entry',
      check: 'live-entry-missing',
      evidence: { profile: '/fixture-profile' }
    })
    expect(error.message).toContain('启动入口与 Hub 记录的运行证据不一致')
    expect(warn.mock.calls[0]?.[2]).toBeNull()
    expect(warn.mock.calls[0]?.[3]).toEqual({ profile: '/fixture-profile' })
  })

  it('按当前语言偏好输出英文原因', () => {
    configurePluginMessages(() => 'en')
    const error = rejectPluginLease({
      reason: 'notRunning',
      check: 'status-not-running',
      instanceId: 'i-3',
      evidence: { status: 'starting' }
    })
    expect(error.message).toContain('Cannot verify the instance runtime state')
    expect(error.message).toContain('the instance has not reached the running state')
  })
})
