import { describe, expect, it } from 'vitest'
import { createInternalRequestTracker, isInternalRequest } from './internal-request'

describe('internal-request', () => {
  it('按大小写不敏感的标记头识别主进程请求', () => {
    expect(isInternalRequest({ 'x-dsh-hub-internal': '1' })).toBe(true)
    expect(isInternalRequest({ 'X-DSH-Hub-Internal': ['1'] })).toBe(true)
    expect(isInternalRequest({ 'x-dsh-hub-internal': '0' })).toBe(false)
    expect(isInternalRequest({ accept: 'application/json' })).toBe(false)
  })

  it('只按请求 ID 排除已标记的请求，未标记请求(含 Service Worker)不受影响', () => {
    const tracker = createInternalRequestTracker()
    expect(tracker.track({ id: 7, requestHeaders: { 'x-dsh-hub-internal': '1' } })).toBe(true)
    expect(tracker.track({ id: 8, requestHeaders: {} })).toBe(false)
    expect(tracker.isInternal(7)).toBe(true)
    expect(tracker.isInternal(8)).toBe(false)

    tracker.release(7)
    expect(tracker.isInternal(7)).toBe(false)
  })
})
