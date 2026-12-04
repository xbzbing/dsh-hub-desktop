import { createHash } from 'node:crypto'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLivePluginClient,
  LivePluginRpcError,
  type LivePluginClient,
  type LivePluginMethod
} from './plugin-live-client'

interface SeenRequest {
  method: string | undefined
  url: string | undefined
  headers: http.IncomingHttpHeaders
  body: unknown
}
type Handler = (
  request: SeenRequest,
  response: http.ServerResponse,
  raw: http.IncomingMessage
) => void
const cleanup: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.unstubAllEnvs()
})

async function server(handler: Handler, host = '127.0.0.1') {
  const seen: SeenRequest[] = []
  const service = http.createServer((raw, response) => {
    const chunks: Buffer[] = []
    raw.on('data', (chunk: Buffer) => chunks.push(chunk))
    raw.on('end', () => {
      const data = Buffer.concat(chunks).toString('utf8')
      const request = {
        method: raw.method,
        url: raw.url,
        headers: raw.headers,
        body: data ? (JSON.parse(data) as unknown) : undefined
      }
      seen.push(request)
      handler(request, response, raw)
    })
  })
  await new Promise<void>((resolve, reject) => {
    service.once('error', reject)
    service.listen(0, host, () => resolve())
  })
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) => {
        service.close((error) => (error ? reject(error) : resolve()))
        service.closeAllConnections()
      })
  )
  const port = (service.address() as AddressInfo).port
  const origin = `http://${host === '::1' ? '[::1]' : host}:${port}`
  return { seen, service, port, origin, connection: { accessUrl: `${origin}/`, port } }
}

function client(
  connection: { accessUrl: string; port: number },
  options: Parameters<typeof createLivePluginClient>[1] = {}
): LivePluginClient {
  const value = createLivePluginClient(connection, options)
  cleanup.push(() => value.close())
  return value
}

function success(
  request: SeenRequest,
  response: http.ServerResponse,
  value: unknown = { changed: true, application: 'applied' }
): void {
  const body = request.body as { rpcId: string }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(
    JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } })
  )
}

async function expectFailure(
  promise: Promise<unknown>,
  outcome: 'rejected' | 'unknown',
  code?: string
): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (failure: unknown) => failure
  )
  expect(error).toBeInstanceOf(LivePluginRpcError)
  expect(error).toMatchObject({ outcome, ...(code === undefined ? {} : { code }) })
  expect((error as Error).message).toBe(
    outcome === 'unknown'
      ? 'Live plugin operation outcome is unknown.'
      : 'Live plugin request was rejected.'
  )
}

describe('live plugin direct RPC', () => {
  it('uses named args, exact envelopes, a new correlation UUID per call and clean paths', async () => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end('isolated no-auth index')
        return
      }
      success(request, response)
    })
    const rpc = client(fixture.connection)
    const args = {
      spec: 'fixture-bundle@1.0.0',
      options: { requestId: 'business-request', enabled: false }
    }
    expect(await rpc.call('installBundle', args)).toEqual({ changed: true, application: 'applied' })
    expect(await rpc.call('installBundle', args)).toEqual({ changed: true, application: 'applied' })
    expect(fixture.seen).toHaveLength(3)
    expect(fixture.seen[0]).toMatchObject({ method: 'GET', url: '/' })
    const first = fixture.seen[1]!
    expect(first).toMatchObject({
      method: 'POST',
      url: '/api/pluginManager/installBundle',
      body: {
        type: 'client-request',
        method: 'pluginManager/installBundle',
        payload: { args }
      }
    })
    const one = first.body as { rpcId: string }
    const two = fixture.seen[2]!.body as { rpcId: string }
    expect(one.rpcId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    )
    expect(two.rpcId).not.toBe(one.rpcId)
    for (const request of fixture.seen) {
      expect(request.headers.authorization).toBeUndefined()
      expect(request.headers.cookie).toBeUndefined()
      expect(request.headers['proxy-authorization']).toBeUndefined()
    }
  })

  it('exchanges the root token once, keeps only the authority cookie, never follows the 303', async () => {
    let ownCookie = ''
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        const name = `dsh-auth-${createHash('sha256').update(request.headers.host!).digest('base64url')}`
        ownCookie = `${name}=v1.isolated-fixture.signature`
        response.writeHead(303, {
          location: './',
          'set-cookie': [
            'other-authority=do-not-forward; Path=/',
            `${ownCookie}; Path=/; HttpOnly; SameSite=Strict`
          ]
        })
        response.end()
        return
      }
      success(request, response, ['fixture'])
    })
    const rpc = client({
      ...fixture.connection,
      accessUrl: `${fixture.origin}/?token=isolated-fixture-token`
    })
    await Promise.all([rpc.connect(), rpc.connect()])
    expect(await rpc.call('listBundles', { offset: 0, limit: 1 })).toEqual(['fixture'])
    expect(fixture.seen).toHaveLength(2)
    expect(fixture.seen[0]).toMatchObject({ method: 'GET', url: '/?token=isolated-fixture-token' })
    expect(fixture.seen[1]!.headers.cookie).toBe(ownCookie)
    expect(fixture.seen[1]!.headers.authorization).toBeUndefined()
    expect(fixture.seen[1]!.url).toBe('/api/pluginManager/listBundles')
  })

  it('uses the exact IPv6 literal directly', async () => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      success(request, response)
    }, '::1')
    await client(fixture.connection).call('listVersionExemptions', {})
    expect(fixture.seen).toHaveLength(2)
    expect(fixture.seen[0]!.headers.host).toBe(`[::1]:${fixture.port}`)
  })

  it.each([
    'http://localhost:1234/',
    'http://example.com:1234/',
    'http://127.1:1234/',
    'http://2130706433:1234/',
    'http://0x7f000001:1234/',
    'http://0177.0.0.1:1234/',
    'http://127.0.0.1.:1234/',
    'http://[0:0:0:0:0:0:0:1]:1234/',
    'http://user:isolated-fixture-token@127.0.0.1:1234/',
    'file:///127.0.0.1/',
    'http://127.0.0.1:1234/api/',
    'http://127.0.0.1:1234/./',
    'http://127.0.0.1:1234/#fragment',
    'http://127.0.0.1:1234/?token=x&token=y',
    'http://127.0.0.1:1234/?other=x',
    'http://127.0.0.1:1234/?token=',
    'http://127.0.0.1:1234/?token=%0a',
    'http://127.0.0.1:1234\\@example.com/',
    ' http://127.0.0.1:1234/',
    'http://127.0.0.1:1235/',
    `http://127.0.0.1:1234/?token=${'x'.repeat(4097)}`
  ])('rejects unsafe or normalized URL spellings without I/O (%#)', (accessUrl) => {
    let error: unknown
    try {
      createLivePluginClient({ accessUrl, port: 1234 })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(LivePluginRpcError)
    expect(error).toMatchObject({ outcome: 'rejected', code: 'invalid-connection' })
    expect((error as Error).message).not.toContain('isolated-fixture-token')
  })

  it.each(['https://example.com/', '//example.com/', '/api/', '/?token=isolated-fixture-token'])(
    'refuses unsafe exchange redirects without following them (%#)',
    async (location) => {
      const fixture = await server((_request, response) => {
        response.writeHead(303, { location })
        response.end()
      })
      const rpc = client({
        ...fixture.connection,
        accessUrl: `${fixture.origin}/?token=isolated-fixture-token`
      })
      await expectFailure(
        rpc.call('installBundle', { spec: 'fixture' }),
        'rejected',
        'auth-redirect-invalid'
      )
      expect(fixture.seen).toHaveLength(1)
    }
  )

  it('does not accept a foreign cookie or a token response missing its own cookie', async () => {
    const fixture = await server((_request, response) => {
      response.writeHead(303, {
        location: './',
        'set-cookie': 'dsh-auth-foreign=isolated-fixture-cookie; Path=/'
      })
      response.end()
    })
    const rpc = client({
      ...fixture.connection,
      accessUrl: `${fixture.origin}/?token=isolated-fixture-token`
    })
    await expectFailure(rpc.connect(), 'rejected', 'auth-cookie-invalid')
    await expectFailure(rpc.connect(), 'rejected', 'auth-cookie-invalid')
    expect(fixture.seen).toHaveLength(1)
  })

  it.each([401, 403, 404])('classifies HTTP %s as rejected even for mutations', async (status) => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      response.writeHead(status)
      response.end('isolated-fixture-secret')
    })
    await expectFailure(
      client(fixture.connection).call('removeBundle', { name: 'fixture' }),
      'rejected',
      'http-rejected'
    )
    expect(fixture.seen).toHaveLength(2)
  })

  it.each([301, 302, 303, 307, 308, 500, 503])(
    'classifies post-dispatch HTTP %s as unknown, never redirects/retries',
    async (status) => {
      const fixture = await server((request, response) => {
        if (request.method === 'GET') {
          response.end()
          return
        }
        response.writeHead(status, { location: 'http://example.com/' })
        response.end('isolated-fixture-secret')
      })
      await expectFailure(
        client(fixture.connection).call('updateBundle', { name: 'fixture' }),
        'unknown',
        'http-failed'
      )
      expect(fixture.seen).toHaveLength(2)
    }
  )

  it.each([
    ['gateway/arguments-invalid', true],
    ['gateway/invocation-unavailable', true],
    ['gateway/input-invalid', true],
    ['gateway/internal', false],
    ['gateway/result-invalid', false],
    ['gateway/cancelled', false],
    ['plugin-manager/failed', false]
  ] as const)(
    'distinguishes matched pre-dispatch error %s from unknown failure',
    async (code, known) => {
      const fixture = await server((request, response) => {
        if (request.method === 'GET') {
          response.end()
          return
        }
        response.end(
          JSON.stringify({
            type: 'server-response',
            rpcId: (request.body as { rpcId: string }).rpcId,
            result: {
              ok: false,
              error: {
                code,
                message: 'isolated-fixture-secret',
                details: { endpoint: 'pluginManager/installBundle' }
              }
            }
          })
        )
      })
      await expectFailure(
        client(fixture.connection).call('installBundle', { spec: 'fixture' }),
        known ? 'rejected' : 'unknown'
      )
      expect(fixture.seen).toHaveLength(2)
    }
  )

  it.each(['pluginManager/removeBundle', undefined])(
    'does not trust a pre-dispatch code for a different or absent endpoint',
    async (endpoint) => {
      const fixture = await server((request, response) => {
        if (request.method === 'GET') {
          response.end()
          return
        }
        response.end(
          JSON.stringify({
            type: 'server-response',
            rpcId: (request.body as { rpcId: string }).rpcId,
            result: {
              ok: false,
              error: {
                code: 'gateway/arguments-invalid',
                message: 'isolated-fixture-secret',
                details: { endpoint }
              }
            }
          })
        )
      })
      await expectFailure(
        client(fixture.connection).call('installBundle', { spec: 'fixture' }),
        'unknown',
        'remote-failed'
      )
    }
  )

  it.each(['invalid-json', 'mismatch', 'missing-result', 'bad-error'])(
    'rejects invalid reply %s as unknown after mutation',
    async (kind) => {
      const fixture = await server((request, response) => {
        if (request.method === 'GET') {
          response.end()
          return
        }
        if (kind === 'invalid-json') {
          response.end('not-json-isolated-fixture-secret')
          return
        }
        response.end(
          JSON.stringify({
            type: 'server-response',
            rpcId: kind === 'mismatch' ? 'wrong' : (request.body as { rpcId: string }).rpcId,
            ...(kind === 'missing-result'
              ? {}
              : {
                  result:
                    kind === 'bad-error'
                      ? { ok: false, error: { code: 'gateway/internal' } }
                      : { ok: true, value: {} }
                })
          })
        )
      })
      await expectFailure(
        client(fixture.connection).call('setBundleEnabled', { name: 'fixture', enabled: true }),
        'unknown',
        'response-invalid'
      )
      expect(fixture.seen).toHaveLength(2)
    }
  )

  it('treats errors on read-only calls as rejected', async () => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      response.end('invalid-json')
    })
    await expectFailure(
      client(fixture.connection).call('listBundles', {}),
      'rejected',
      'response-invalid'
    )
  })

  it('runs assertCurrent before auth and again after asynchronous preparation before RPC dispatch', async () => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      success(request, response)
    })
    const assertCurrent = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('isolated-fixture-secret'))
    await expectFailure(
      client(fixture.connection, { assertCurrent }).call('installBundle', { spec: 'fixture' }),
      'rejected',
      'connection-stale'
    )
    expect(assertCurrent).toHaveBeenCalledTimes(2)
    expect(fixture.seen).toHaveLength(1)
  })

  it('validates method and named plain JSON args before making any connection', async () => {
    const fixture = await server((_request, response) => response.end())
    const rpc = client(fixture.connection)
    for (const method of ['inspectBundle', '../removeBundle', 'otherProvider/installBundle']) {
      await expectFailure(rpc.call(method as LivePluginMethod, {}), 'rejected', 'invalid-arguments')
    }
    await expectFailure(
      rpc.call('installBundle', [] as unknown as Record<string, unknown>),
      'rejected',
      'invalid-arguments'
    )
    const getter = vi.fn(() => 'fixture')
    await expectFailure(
      rpc.call('installBundle', {
        get spec() {
          return getter()
        }
      }),
      'rejected',
      'invalid-arguments'
    )
    expect(getter).not.toHaveBeenCalled()
    await expectFailure(
      rpc.call('installBundle', { spec: 'x'.repeat(256 * 1024) }),
      'rejected',
      'request-too-large'
    )
    expect(fixture.seen).toHaveLength(0)
  })

  it.each(['declared-length', 'chunked-length', 'compressed', 'header-size', 'header-count'])(
    'bounds response resources before accepting mutations (%s)',
    async (kind) => {
      const fixture = await server((request, response) => {
        if (request.method === 'GET') {
          response.end()
          return
        }
        if (kind === 'declared-length') {
          response.writeHead(200, { 'content-length': '257' })
          response.end('x'.repeat(257))
        } else if (kind === 'chunked-length') {
          response.writeHead(200)
          response.write('x'.repeat(128))
          response.end('x'.repeat(129))
        } else if (kind === 'compressed') {
          response.writeHead(200, { 'content-encoding': 'gzip' })
          response.end('pretend-compressed')
        } else if (kind === 'header-size') {
          response.writeHead(200, { 'x-fixture': 'x'.repeat(17 * 1024) })
          response.end()
        } else {
          response.writeHead(
            200,
            Object.fromEntries(
              Array.from({ length: 130 }, (_, index) => [`x-fixture-${index}`, 'v'])
            )
          )
          response.end()
        }
      })
      await expectFailure(
        client(fixture.connection, { maxResponseBytes: 256 }).call('installBundle', {
          spec: 'fixture'
        }),
        'unknown'
      )
      expect(fixture.seen).toHaveLength(2)
    }
  )

  it('bounds the auth response before any mutation is dispatched', async () => {
    const fixture = await server((_request, response) => response.end('x'.repeat(257)))
    await expectFailure(
      client(fixture.connection, { maxResponseBytes: 256 }).call('installBundle', {
        spec: 'fixture'
      }),
      'rejected',
      'response-too-large'
    )
    expect(fixture.seen).toHaveLength(1)
  })

  it('covers a stalled response body with the overall mutation deadline', async () => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.flushHeaders()
      response.write('{"type":')
    })
    await expectFailure(
      client(fixture.connection, { timeoutMs: 100 }).call('installBundle', { spec: 'fixture' }),
      'unknown',
      'timeout'
    )
    expect(fixture.seen).toHaveLength(2)
  })

  it('bounds stalled root auth independently and never dispatches a mutation', async () => {
    const fixture = await server((_request, response) => {
      response.writeHead(200)
      response.flushHeaders()
      response.write('unfinished-index')
    })
    await expectFailure(
      client(fixture.connection, { authTimeoutMs: 100 }).call('installBundle', { spec: 'fixture' }),
      'rejected',
      'timeout'
    )
    expect(fixture.seen).toHaveLength(1)
  })

  it.each(['before-response', 'incomplete-body'])(
    'treats a post-dispatch disconnect as unknown without a retry (%s)',
    async (kind) => {
      const fixture = await server((request, response, raw) => {
        if (request.method === 'GET') {
          response.end()
          return
        }
        if (kind === 'before-response') {
          raw.socket.destroy()
          return
        }
        response.writeHead(200, { 'content-length': 100 })
        response.flushHeaders()
        response.write('partial', () => raw.socket.destroy())
      })
      await expectFailure(
        client(fixture.connection).call('removeBundle', { name: 'fixture' }),
        'unknown'
      )
      expect(fixture.seen).toHaveLength(2)
    }
  )

  it('close aborts an in-flight mutation and closes its socket without replay', async () => {
    let dispatched: () => void = () => undefined
    const received = new Promise<void>((resolve) => {
      dispatched = resolve
    })
    let disconnected: () => void = () => undefined
    const socketClosed = new Promise<void>((resolve) => {
      disconnected = resolve
    })
    const fixture = await server((request, response, raw) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      raw.socket.once('close', disconnected)
      response.writeHead(200)
      response.flushHeaders()
      response.write('partial')
      dispatched()
    })
    const rpc = client(fixture.connection)
    const operation = rpc.call('setVersionExemption', { target: 'fixture@1', enabled: true })
    await received
    rpc.close()
    await expectFailure(operation, 'unknown', 'client-closed')
    await socketClosed
    await expectFailure(rpc.call('listBundles', {}), 'rejected', 'client-closed')
    await expectFailure(rpc.connect(), 'rejected', 'client-closed')
    expect(fixture.seen).toHaveLength(2)
  })

  it('close during asynchronous assertCurrent prevents dispatch', async () => {
    let release: () => void = () => undefined
    const preparing = new Promise<void>((resolve) => {
      release = resolve
    })
    const fixture = await server((_request, response) => response.end())
    const rpc = client(fixture.connection, { assertCurrent: () => preparing })
    const operation = rpc.call('installBundle', { spec: 'fixture' })
    rpc.close()
    release()
    await expectFailure(operation, 'rejected', 'client-closed')
    expect(fixture.seen).toHaveLength(0)
  })

  it('snapshots args before async auth and supports void business results', async () => {
    let release: () => void = () => undefined
    const preparing = new Promise<void>((resolve) => {
      release = resolve
    })
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      response.end(
        JSON.stringify({
          type: 'server-response',
          rpcId: (request.body as { rpcId: string }).rpcId,
          result: { ok: true }
        })
      )
    })
    const rpc = client(fixture.connection, { assertCurrent: () => preparing })
    const args = { name: 'fixture-before', enabled: true, options: undefined }
    const { call } = rpc
    const operation = call('setBundleEnabled', args)
    args.name = 'fixture-after'
    release()
    expect(await operation).toBeUndefined()
    expect(fixture.seen[1]!.body).toMatchObject({
      payload: { args: { name: 'fixture-before', enabled: true } }
    })
    expect(
      (fixture.seen[1]!.body as { payload: { args: object } }).payload.args
    ).not.toHaveProperty('options')
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 8 * 1024 * 1024 + 1])(
    'rejects invalid response limits before connecting (%#)',
    (maxResponseBytes) => {
      expect(() =>
        client({ accessUrl: 'http://127.0.0.1:1234/', port: 1234 }, { maxResponseBytes })
      ).toThrow(LivePluginRpcError)
    }
  )

  it('sanitizes URL parser failures as rejected', () => {
    expect(() =>
      createLivePluginClient({
        accessUrl: 'http://127.0.0.1:65536/?token=otpwfc-tzloaqk-zieuum',
        port: 1234
      })
    ).toThrow('Live plugin request was rejected.')
  })

  it('refuses a mutation before auth when the current runtime has changed', async () => {
    const fixture = await server((_request, response) => response.end())
    const assertCurrent = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error('isolated-fixture-secret'))
    await expectFailure(
      client(fixture.connection, { assertCurrent }).call('updateBundle', { name: 'fixture' }),
      'rejected',
      'connection-stale'
    )
    expect(fixture.seen).toHaveLength(0)
  })

  it('recognizes only matched pre-dispatch access denial', async () => {
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      response.end(
        JSON.stringify({
          type: 'server-response',
          rpcId: (request.body as { rpcId: string }).rpcId,
          result: {
            ok: false,
            error: {
              code: 'remote-access/denied',
              message: 'isolated-fixture-secret',
              details: { action: 'pluginManager/removeBundle' }
            }
          }
        })
      )
    })
    await expectFailure(
      client(fixture.connection).call('removeBundle', { name: 'fixture' }),
      'rejected',
      'remote-access/denied'
    )
  })

  it('ignores global proxy variables and never uses the fake proxy', async () => {
    const proxy = await server((_request, response) => response.end('unexpected-proxy'))
    vi.stubEnv('HTTP_PROXY', proxy.origin)
    vi.stubEnv('HTTPS_PROXY', proxy.origin)
    vi.stubEnv('ALL_PROXY', proxy.origin)
    vi.stubEnv('NO_PROXY', '')
    vi.stubEnv('NODE_USE_ENV_PROXY', '1')
    const fixture = await server((request, response) => {
      if (request.method === 'GET') {
        response.end()
        return
      }
      success(request, response)
    })
    await client(fixture.connection).call('installBundle', { spec: 'fixture' })
    expect(proxy.seen).toHaveLength(0)
    expect(fixture.seen).toHaveLength(2)
  })

  it.each(['duplicate', 'wrong-domain', 'wrong-path'])(
    'rejects an invalid authority cookie before dispatch (%s)',
    async (kind) => {
      const fixture = await server((request, response) => {
        const name = `dsh-auth-${createHash('sha256').update(request.headers.host!).digest('base64url')}`
        const ownCookie = `${name}=v1.isolated-fixture.signature; Path=/`
        response.writeHead(303, {
          location: './',
          'set-cookie':
            kind === 'duplicate'
              ? [ownCookie, ownCookie]
              : kind === 'wrong-domain'
                ? `${ownCookie}; Domain=example.com`
                : ownCookie.replace('Path=/', 'Path=/other')
        })
        response.end()
      })
      await expectFailure(
        client({
          ...fixture.connection,
          accessUrl: `${fixture.origin}/?token=isolated-fixture-token`
        }).call('installBundle', { spec: 'fixture' }),
        'rejected',
        'auth-cookie-invalid'
      )
      expect(fixture.seen).toHaveLength(1)
    }
  )

  it('rejects unsafe JSON values without dispatching or invoking toJSON', async () => {
    const fixture = await server((_request, response) => response.end())
    const rpc = client(fixture.connection)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const toJSON = vi.fn(() => 'fixture')
    for (const args of [
      { cyclic },
      { options: { toJSON } },
      { options: Number.NaN },
      { options: BigInt(1) },
      { options: new Date(0) },
      { options: [undefined] }
    ]) {
      await expectFailure(rpc.call('installBundle', args), 'rejected', 'invalid-arguments')
    }
    expect(toJSON).not.toHaveBeenCalled()
    expect(fixture.seen).toHaveLength(0)
  })

  it('bounds URL length after token percent-encoding', () => {
    expect(() =>
      createLivePluginClient({
        accessUrl: `http://127.0.0.1:1234/?token=${'中'.repeat(1000)}`,
        port: 1234
      })
    ).toThrow('Live plugin request was rejected.')
  })
})
