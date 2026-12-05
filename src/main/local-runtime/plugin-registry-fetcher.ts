/** npm 元数据与包体取数；只允许镜像包体的一次固定 CDN 跳转。 */
import type { PluginRegistryOption } from '@shared/contracts'
import { pluginRegistryUrl } from '@shared/settings'
import { SECURITY_LIMITS } from './plugin-security/limits'
import {
  defaultSecurityFetcher,
  readLimited,
  SecurityFetchError,
  type FetchOptions,
  type SecurityFetcher
} from './plugin-security/net'

type Resource = 'metadata' | 'tarball'
type Reason = 'network' | 'timeout' | 'redirect' | 'http' | 'too-large' | 'parse' | 'read'

/** 只保留安全分类，不携带 URL、请求头或上游错误。 */
export class RegistryArtifactFetchError extends SecurityFetchError {
  readonly resource: Resource
  readonly reason: Reason

  constructor(resource: Resource, reason: Reason, status: number | null = null) {
    const code = reason === 'redirect' || reason === 'read' ? 'network' : reason
    const message =
      reason === 'http'
        ? `Registry ${resource} HTTP ${status}`
        : `Registry ${resource} ${reason} failure`
    super(code, message, status)
    this.name = 'RegistryArtifactFetchError'
    this.resource = resource
    this.reason = reason
  }
}

const CDN_ORIGIN = 'https://cdn.npmmirror.com'
const MAX_URL_LENGTH = 8192

function checkedUrl(value: string, origin: string, resource: Resource, base?: string): string {
  const refuse = (): never => {
    throw new RegistryArtifactFetchError(resource, 'redirect')
  }
  if (
    value.length === 0 ||
    value.length > MAX_URL_LENGTH ||
    (base === undefined && !/^https:\/\//i.test(value))
  ) {
    return refuse()
  }
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code <= 32 || (code >= 127 && code <= 159) || character === '\\' || character === '#') {
      return refuse()
    }
  }
  // URL 解析会抹掉空 userinfo，先拒绝原始 authority 中的 @。
  const authority = /^(?:[a-z][a-z\d+.-]*:)?\/{2,}([^/?#]*)/i.exec(value)?.[1]
  if (authority?.includes('@')) return refuse()
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return refuse()
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    url.port !== '' ||
    url.username !== '' ||
    url.hash !== '' ||
    url.href.length > MAX_URL_LENGTH
  ) {
    return refuse()
  }
  return url.href
}

/** 原始 registry URL 在规范化与缓存复用之前必须通过相同的来源和字符约束。 */
export function allowedRegistryArtifactUrl(
  raw: string | null,
  registry: PluginRegistryOption
): string | null {
  if (raw === null) return null
  try {
    return checkedUrl(raw, pluginRegistryUrl(registry), 'tarball')
  } catch (error) {
    if (error instanceof RegistryArtifactFetchError) return null
    throw error
  }
}

/** 清理失败不能替换原错误，也不能拖延请求的 deadline。 */
function safeCancel(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {})
  } catch {
    // 清理只是尽力而为。
  }
}

export function createRegistryArtifactFetcher(registry: PluginRegistryOption): SecurityFetcher {
  const origin = pluginRegistryUrl(registry)

  async function readResource(
    initialUrl: string,
    resource: Resource,
    options: FetchOptions
  ): Promise<Buffer> {
    let url = checkedUrl(initialUrl, origin, resource)
    const defaultMaximum =
      resource === 'metadata' ? SECURITY_LIMITS.maxManifestBytes : SECURITY_LIMITS.maxTarballBytes
    const hardMaximum =
      resource === 'metadata' ? SECURITY_LIMITS.maxPackumentBytes : SECURITY_LIMITS.maxTarballBytes
    const requestedMaximum = options.maxBytes === undefined ? defaultMaximum : options.maxBytes
    const timeoutMs =
      options.timeoutMs === undefined ? SECURITY_LIMITS.requestTimeoutMs : options.timeoutMs
    if (!Number.isSafeInteger(requestedMaximum) || requestedMaximum <= 0) {
      throw new RegistryArtifactFetchError(resource, 'too-large')
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RegistryArtifactFetchError(resource, 'timeout')
    }
    const maxBytes = Math.min(hardMaximum, requestedMaximum)
    // 同一个 signal 覆盖初始请求、唯一跳转和最终响应体，预算只能缩小。
    const signal = AbortSignal.timeout(Math.min(timeoutMs, SECURITY_LIMITS.requestTimeoutMs))
    const headers: Record<string, string> = { 'user-agent': 'dsh-hub-desktop' }
    if (resource === 'metadata') headers['accept'] = 'application/json'

    for (let hop = 0; ; hop++) {
      if (signal.aborted) throw new RegistryArtifactFetchError(resource, 'timeout')
      let response: Response
      try {
        response = await fetch(url, { method: 'GET', redirect: 'manual', headers, signal })
      } catch {
        throw new RegistryArtifactFetchError(resource, signal.aborted ? 'timeout' : 'network')
      }
      if (signal.aborted) {
        safeCancel(response)
        throw new RegistryArtifactFetchError(resource, 'timeout')
      }
      if (response.status >= 300 && response.status < 400) {
        safeCancel(response)
        const location = response.headers.get('location')
        if (
          ![301, 302, 303, 307, 308].includes(response.status) ||
          registry !== 'npmmirror' ||
          resource !== 'tarball' ||
          hop !== 0 ||
          location === null
        ) {
          throw new RegistryArtifactFetchError(resource, 'redirect')
        }
        url = checkedUrl(location, CDN_ORIGIN, resource, url)
        continue
      }
      if (!response.ok) {
        safeCancel(response)
        throw new RegistryArtifactFetchError(resource, 'http', response.status)
      }
      try {
        const bytes = await readLimited(response, maxBytes)
        if (signal.aborted) throw new RegistryArtifactFetchError(resource, 'timeout')
        return bytes
      } catch (error) {
        safeCancel(response)
        const reason = signal.aborted
          ? 'timeout'
          : error instanceof SecurityFetchError && error.code === 'too-large'
            ? 'too-large'
            : 'read'
        throw new RegistryArtifactFetchError(resource, reason)
      }
    }
  }

  return {
    async fetchJson(url, options = {}) {
      const bytes = await readResource(url, 'metadata', options)
      try {
        return JSON.parse(bytes.toString('utf8')) as unknown
      } catch {
        throw new RegistryArtifactFetchError('metadata', 'parse')
      }
    },
    fetchBytes(url, options = {}) {
      return readResource(url, 'tarball', options)
    },
    postJson: defaultSecurityFetcher.postJson
  }
}
