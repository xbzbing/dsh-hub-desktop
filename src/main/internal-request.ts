/**
 * 主进程发起的认证/健康探测请求标记。
 *
 * Electron 的 onHeadersReceived 详情不包含请求头，因此用 onBeforeSendHeaders
 * 记录带标记的请求 ID，供 onHeadersReceived 排除主进程探测；不能按
 * webContentsId 过滤，因为 Service Worker 等合法工作区请求同样没有它。
 */
export const INTERNAL_REQUEST_HEADER = 'x-dsh-hub-internal'

export interface InternalRequestHeaderDetails {
  id: number
  requestHeaders: Record<string, string | string[] | undefined>
}

export function isInternalRequest(headers: Record<string, string | string[] | undefined>): boolean {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== INTERNAL_REQUEST_HEADER) continue
    return Array.isArray(value) ? value.includes('1') : value === '1'
  }
  return false
}

export interface InternalRequestTracker {
  track(details: InternalRequestHeaderDetails): boolean
  isInternal(id: number): boolean
  release(id: number): void
}

export function createInternalRequestTracker(): InternalRequestTracker {
  const ids = new Set<number>()
  return {
    track({ id, requestHeaders }) {
      const internal = isInternalRequest(requestHeaders)
      if (internal) ids.add(id)
      return internal
    },
    isInternal(id) {
      return ids.has(id)
    },
    release(id) {
      ids.delete(id)
    }
  }
}
