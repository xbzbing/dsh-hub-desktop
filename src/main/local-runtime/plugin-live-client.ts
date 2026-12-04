import { createHash, randomUUID } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import type { LivePluginConnection } from './plugin-live-contracts'

const METHODS = [
  'listBundles',
  'installBundle',
  'updateBundle',
  'removeBundle',
  'setBundleEnabled',
  'setVersionExemption',
  'listVersionExemptions'
] as const

export type LivePluginMethod = (typeof METHODS)[number]
export interface LivePluginClientOptions {
  timeoutMs?: number
  authTimeoutMs?: number
  maxResponseBytes?: number
  assertCurrent?: () => Promise<void>
  /** 只取消认证和只读准备；HTTP 中断不能冒充 Host 写操作已取消。 */
  preparationSignal?: AbortSignal
}
export interface LivePluginClient {
  connect(): Promise<void>
  call(method: LivePluginMethod, args: Record<string, unknown>): Promise<unknown>
  close(): void
}

/** Unknown means the mutation may have run; callers must not retry or fall back to CLI. */
export class LivePluginRpcError extends Error {
  constructor(
    readonly outcome: 'rejected' | 'unknown',
    readonly code: string = 'live-rpc-failed'
  ) {
    super(
      outcome === 'unknown'
        ? 'Live plugin operation outcome is unknown.'
        : 'Live plugin request was rejected.'
    )
    this.name = 'LivePluginRpcError'
  }
}

const MAX_REQUEST_BYTES = 256 * 1024
const MAX_HEADER_BYTES = 16 * 1024
const PRE_DISPATCH_CODES = new Set([
  'gateway/ambiguous-endpoint',
  'gateway/arguments-invalid',
  'gateway/binding-invalid',
  'gateway/definition-unavailable',
  'gateway/input-invalid',
  'gateway/invocation-unavailable',
  'gateway/method-unavailable',
  'gateway/peer-disposed',
  'gateway/service-unavailable',
  'gateway/signature-invalid'
])

function rejected(code: string): LivePluginRpcError {
  return new LivePluginRpcError('rejected', code)
}

function boundedOption(value: number | undefined, fallback: number, maximum: number): number {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result <= 0 || result > maximum)
    throw rejected('invalid-options')
  return result
}

function hasUnsafeUrlCharacters(value: string, rejectBackslash = true): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 32 || code === 127 || (rejectBackslash && code === 92)) return true
  }
  return false
}

function parseConnection(connection: LivePluginConnection): URL {
  // Inspect the spelling before URL parsing: WHATWG normalizes short/numeric IPv4 hosts.
  const raw = connection.accessUrl
  if (typeof raw !== 'string' || raw.length > 8192 || hasUnsafeUrlCharacters(raw)) {
    throw rejected('invalid-connection')
  }
  const match =
    /^(https?):\/\/(127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?(?:\/(?:\?[^#]*)?)?$/u.exec(raw)
  if (
    !match ||
    !Number.isSafeInteger(connection.port) ||
    connection.port < 1 ||
    connection.port > 65535
  ) {
    throw rejected('invalid-connection')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw rejected('invalid-connection')
  }
  if (url.href.length > 8192) throw rejected('invalid-connection')
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
  if (
    port !== connection.port ||
    url.pathname !== '/' ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw rejected('invalid-connection')
  }
  const entries = [...url.searchParams]
  if (
    entries.length > 1 ||
    entries.some(
      ([key, token]) =>
        key !== 'token' ||
        token.length === 0 ||
        token.length > 4096 ||
        hasUnsafeUrlCharacters(token, false)
    )
  ) {
    throw rejected('invalid-connection')
  }
  return url
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Snapshot JSON data without executing getters/toJSON across an asynchronous dispatch boundary. */
function jsonSnapshot(value: unknown, depth = 0, ancestors = new Set<object>()): unknown {
  if (depth > 32) throw rejected('invalid-arguments')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value.length > MAX_REQUEST_BYTES) throw rejected('request-too-large')
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || value === null || ancestors.has(value))
    throw rejected('invalid-arguments')
  const prototype: unknown = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
    throw rejected('invalid-arguments')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_REQUEST_BYTES) throw rejected('request-too-large')
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor || !('value' in descriptor)) throw rejected('invalid-arguments')
        return jsonSnapshot(descriptor.value, depth + 1, ancestors)
      })
    }
    const entries = Reflect.ownKeys(value).map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (typeof key !== 'string' || !descriptor || !('value' in descriptor))
        throw rejected('invalid-arguments')
      if (descriptor.value === undefined) return []
      return [[key, jsonSnapshot(descriptor.value, depth + 1, ancestors)]]
    })
    return Object.fromEntries(entries.flat())
  } finally {
    ancestors.delete(value)
  }
}

function exchangeCookie(headers: http.IncomingHttpHeaders, url: URL): string {
  const authority = url.protocol === 'https:' ? url.origin : url.host
  const expected = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
  const matching = (headers['set-cookie'] ?? []).filter(
    (cookie) => cookie.split('=', 1)[0] === expected
  )
  if (matching.length !== 1) throw rejected('auth-cookie-invalid')
  const parts = matching[0]!.split(';').map((part) => part.trim())
  const pair = parts[0]!
  const value = pair.slice(expected.length + 1)
  if (
    value.length === 0 ||
    value.length > 4096 ||
    !/^[A-Za-z0-9._~-]+$/u.test(value) ||
    parts
      .slice(1)
      .some((part) => /^domain=/iu.test(part) || (/^path=/iu.test(part) && part !== 'Path=/'))
  ) {
    throw rejected('auth-cookie-invalid')
  }
  return pair
}

function assertExchangeLocation(location: string | undefined, url: URL): void {
  if (location === undefined) return
  if (hasUnsafeUrlCharacters(location)) throw rejected('auth-redirect-invalid')
  const target = new URL(location, url.origin)
  if (
    target.origin !== url.origin ||
    target.pathname !== '/' ||
    target.search ||
    target.hash ||
    target.username ||
    target.password
  ) {
    throw rejected('auth-redirect-invalid')
  }
}

interface HttpReply {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

/** Direct literal-loopback HTTP; no Electron cookie jar, proxy, redirect, persistence, or retry. */
export function createLivePluginClient(
  connection: LivePluginConnection,
  options: LivePluginClientOptions = {}
): LivePluginClient {
  let url: URL | undefined = parseConnection(connection)
  const timeoutMs = boundedOption(options.timeoutMs, 600_000, 1_800_000)
  const authTimeoutMs = boundedOption(options.authTimeoutMs, 10_000, 60_000)
  const maxResponseBytes = boundedOption(options.maxResponseBytes, 2 * 1024 * 1024, 8 * 1024 * 1024)
  const checkCurrent = options.assertCurrent
  const preparationSignal = options.preparationSignal
  let cookie: string | undefined
  let closed = false
  let connecting: Promise<void> | undefined
  const pending = new Set<() => void>()

  function assertOpen(): void {
    if (closed) throw rejected('client-closed')
  }

  async function assertCurrent(): Promise<void> {
    assertOpen()
    try {
      await checkCurrent?.()
    } catch {
      throw rejected('connection-stale')
    }
    assertOpen()
  }

  function request(
    path: string,
    body: Buffer | undefined,
    deadlineMs: number,
    mutating: boolean
  ): Promise<HttpReply> {
    assertOpen()
    const target = url!
    return new Promise((resolve, reject) => {
      let req: http.ClientRequest | undefined
      let response: http.IncomingMessage | undefined
      let settled = false
      const signal = mutating ? undefined : preparationSignal
      const cancelPreparation = (): void => fail('preparation-cancelled', true)
      const timer = setTimeout(() => fail('timeout'), deadlineMs)
      function finish(): void {
        settled = true
        clearTimeout(timer)
        pending.delete(cancel)
        signal?.removeEventListener('abort', cancelPreparation)
      }
      function fail(code: string, knownRejection = false): void {
        if (settled) return
        finish()
        response?.destroy()
        req?.destroy()
        reject(new LivePluginRpcError(mutating && !knownRejection ? 'unknown' : 'rejected', code))
      }
      function cancel(): void {
        fail('client-closed')
      }
      pending.add(cancel)
      signal?.addEventListener('abort', cancelPreparation, { once: true })
      if (signal?.aborted) {
        cancelPreparation()
        return
      }
      try {
        const headers: http.OutgoingHttpHeaders = {
          accept: 'application/json',
          'accept-encoding': 'identity'
        }
        if (body !== undefined) {
          headers['content-type'] = 'application/json'
          headers['content-length'] = body.length
          if (cookie !== undefined) headers.cookie = cookie
        }
        req = (target.protocol === 'https:' ? https : http).request(
          {
            protocol: target.protocol,
            hostname: target.hostname === '[::1]' ? '::1' : '127.0.0.1',
            port: Number(target.port) || (target.protocol === 'https:' ? 443 : 80),
            path,
            method: body === undefined ? 'GET' : 'POST',
            headers,
            agent: false,
            maxHeaderSize: MAX_HEADER_BYTES
          },
          (incoming) => {
            response = incoming
            incoming.on('error', () => fail('response-incomplete'))
            incoming.on('aborted', () => fail('response-incomplete'))
            incoming.on('close', () => {
              if (!incoming.complete) fail('response-incomplete')
            })
            const status = incoming.statusCode ?? 0
            if ([401, 403, 404].includes(status)) {
              fail('http-rejected', true)
              return
            }
            if (body !== undefined && status !== 200) {
              fail('http-failed')
              return
            }
            if (body === undefined && status !== 200 && status !== 303) {
              fail('auth-failed')
              return
            }
            const encoding = incoming.headers['content-encoding']
            const length = incoming.headers['content-length']
            if (incoming.rawHeaders.length > 256) {
              fail('response-headers-too-large')
              return
            }
            if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
              fail('response-encoding')
              return
            }
            if (
              length !== undefined &&
              (!/^[0-9]+$/u.test(length) ||
                !Number.isSafeInteger(Number(length)) ||
                Number(length) > maxResponseBytes)
            ) {
              fail('response-too-large')
              return
            }
            let size = 0
            const chunks: Buffer[] = []
            incoming.on('data', (chunk: Buffer) => {
              size += chunk.length
              if (size > maxResponseBytes) {
                fail('response-too-large')
                return
              }
              chunks.push(chunk)
            })
            incoming.on('end', () => {
              if (settled) return
              if (!incoming.complete || (length !== undefined && size !== Number(length))) {
                fail('response-incomplete')
                return
              }
              finish()
              resolve({ status, headers: incoming.headers, body: Buffer.concat(chunks, size) })
            })
          }
        )
        req.on('error', () => fail('transport-failed'))
        req.end(body)
      } catch {
        fail('transport-failed')
      }
    })
  }

  async function authenticate(): Promise<void> {
    await assertCurrent()
    const target = url!
    const hasToken = target.searchParams.has('token')
    const reply = await request(`/${target.search}`, undefined, authTimeoutMs, false)
    assertOpen()
    if (hasToken) {
      if (reply.status !== 303) throw rejected('auth-failed')
      try {
        assertExchangeLocation(reply.headers.location, target)
        cookie = exchangeCookie(reply.headers, target)
      } catch (error) {
        throw error instanceof LivePluginRpcError ? error : rejected('auth-failed')
      }
    } else if (reply.status !== 200) {
      throw rejected('auth-failed')
    }
    // Retain only the clean authority and in-memory cookie after exchange.
    target.search = ''
  }

  function connect(): Promise<void> {
    try {
      assertOpen()
      connecting ??= authenticate()
      return connecting
    } catch (error) {
      return Promise.reject(error)
    }
  }

  return {
    connect,
    async call(method, args) {
      assertOpen()
      if (!METHODS.includes(method) || !isRecord(args)) throw rejected('invalid-arguments')
      let body: Buffer
      const rpcId = randomUUID()
      const endpoint = `pluginManager/${method}`
      try {
        body = Buffer.from(
          JSON.stringify({
            type: 'client-request',
            rpcId,
            method: endpoint,
            payload: { args: jsonSnapshot(args) }
          })
        )
      } catch (error) {
        throw error instanceof LivePluginRpcError ? error : rejected('invalid-arguments')
      }
      if (body.length > MAX_REQUEST_BYTES) throw rejected('request-too-large')
      await connect()
      await assertCurrent()
      const mutating = method !== 'listBundles' && method !== 'listVersionExemptions'
      const reply = await request(`/api/${endpoint}`, body, timeoutMs, mutating)
      try {
        const value: unknown = JSON.parse(reply.body.toString('utf8'))
        if (
          !isRecord(value) ||
          value.type !== 'server-response' ||
          value.rpcId !== rpcId ||
          !isRecord(value.result)
        )
          throw new Error()
        const result = value.result
        if (result.ok === true) return result.value
        if (
          result.ok !== false ||
          !isRecord(result.error) ||
          typeof result.error.code !== 'string' ||
          typeof result.error.message !== 'string' ||
          !isRecord(result.error.details)
        )
          throw new Error()
        const error = result.error
        const details = result.error.details
        const knownRejection =
          (PRE_DISPATCH_CODES.has(error.code as string) && details.endpoint === endpoint) ||
          (error.code === 'remote-access/denied' && details.action === endpoint)
        throw new LivePluginRpcError(
          mutating && !knownRejection ? 'unknown' : 'rejected',
          knownRejection ? (error.code as string) : 'remote-failed'
        )
      } catch (error) {
        if (error instanceof LivePluginRpcError) throw error
        throw new LivePluginRpcError(mutating ? 'unknown' : 'rejected', 'response-invalid')
      }
    },
    close() {
      closed = true
      cookie = undefined
      url = undefined
      for (const cancel of pending) cancel()
    }
  }
}
