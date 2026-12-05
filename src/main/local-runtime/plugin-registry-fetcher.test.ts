import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createRegistryArtifactFetcher,
  RegistryArtifactFetchError
} from './plugin-registry-fetcher'
import { SECURITY_LIMITS } from './plugin-security/limits'
import { defaultSecurityFetcher, SecurityFetchError } from './plugin-security/net'
import { fetchVersionManifest } from './plugin-security/registry'

const mirror = 'https://registry.npmmirror.com/demo/-/demo-1.0.0.tgz'
const npm = 'https://registry.npmjs.org/demo/-/demo-1.0.0.tgz'
const cdn = 'https://cdn.npmmirror.com/packages/demo/1.0.0/demo-1.0.0.tgz'
const metadata = 'https://registry.npmmirror.com/demo/1.0.0'
const fetchStub = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchStub.mockReset()
  vi.stubGlobal('fetch', fetchStub)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function redirect(location: string | null, status = 302): Response {
  return new Response('redirect body', {
    status,
    headers: location === null ? {} : { location }
  })
}

function responseWithLocation(location: string): Response {
  const response = redirect(null)
  const get = response.headers.get.bind(response.headers)
  vi.spyOn(response.headers, 'get').mockImplementation((name) =>
    name.toLowerCase() === 'location' ? location : get(name)
  )
  return response
}

async function failure(promise: Promise<unknown>): Promise<RegistryArtifactFetchError> {
  const error: unknown = await promise.catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(RegistryArtifactFetchError)
  expect(error).toBeInstanceOf(SecurityFetchError)
  return error as RegistryArtifactFetchError
}

function fakeDeadlines() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
    const controller = new AbortController()
    setTimeout(
      () => controller.abort(new DOMException('secret timeout', 'TimeoutError')),
      milliseconds
    )
    return controller.signal
  })
}

function abortingBody(signal: AbortSignal): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      }
    })
  )
}

describe('createRegistryArtifactFetcher', () => {
  it('allows only the fixed npmmirror tarball CDN hop with one signal and fixed headers', async () => {
    const first = redirect(cdn)
    const cancel = vi.spyOn(first.body!, 'cancel')
    fetchStub.mockResolvedValueOnce(first).mockResolvedValueOnce(new Response('tarball'))
    const timeout = vi.spyOn(AbortSignal, 'timeout')

    const bytes = await createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror, {
      headers: { Authorization: 'secret', Cookie: 'session=secret', 'user-agent': 'custom' }
    })

    expect(bytes).toEqual(Buffer.from('tarball'))
    expect(fetchStub.mock.calls.map(([url]) => url)).toEqual([mirror, cdn])
    expect(cancel).toHaveBeenCalledOnce()
    expect(timeout).toHaveBeenCalledExactlyOnceWith(SECURITY_LIMITS.requestTimeoutMs)
    const signal = fetchStub.mock.calls[0]![1]!.signal
    expect(signal).toBeInstanceOf(AbortSignal)
    for (const [, init] of fetchStub.mock.calls) {
      expect(init).toEqual({
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'user-agent': 'dsh-hub-desktop' }
      })
    }
  })

  it.each([
    ['npmmirror', mirror],
    ['npmjs', npm]
  ] as const)('accepts direct 200 from %s registry', async (registry, url) => {
    fetchStub.mockResolvedValue(new Response('direct'))
    expect(await createRegistryArtifactFetcher(registry).fetchBytes(url)).toEqual(
      Buffer.from('direct')
    )
    expect(fetchStub).toHaveBeenCalledOnce()
  })

  it('parses direct metadata and never forwards extra headers', async () => {
    fetchStub.mockResolvedValue(new Response('{"name":"demo","version":"1.0.0"}'))
    await expect(
      createRegistryArtifactFetcher('npmmirror').fetchJson(metadata, {
        headers: { authorization: 'secret', cookie: 'secret', accept: '*/*' }
      })
    ).resolves.toEqual({ name: 'demo', version: '1.0.0' })
    expect(fetchStub.mock.calls[0]![1]!.headers).toEqual({
      'user-agent': 'dsh-hub-desktop',
      accept: 'application/json'
    })
  })

  it('keeps POST on the existing fetcher without expanding this GET policy', () => {
    expect(createRegistryArtifactFetcher('npmmirror').postJson).toBe(
      defaultSecurityFetcher.postJson
    )
  })

  it.each([
    ['npmmirror', 'metadata', metadata],
    ['npmjs', 'metadata', 'https://registry.npmjs.org/demo/1.0.0'],
    ['npmjs', 'tarball', npm]
  ] as const)('rejects %s %s redirects before a CDN request', async (registry, resource, url) => {
    const response = redirect(cdn)
    const cancel = vi.spyOn(response.body!, 'cancel').mockRejectedValue(new Error('secret cancel'))
    fetchStub.mockResolvedValue(response)
    const fetcher = createRegistryArtifactFetcher(registry)
    const error = await failure(
      resource === 'metadata' ? fetcher.fetchJson(url) : fetcher.fetchBytes(url)
    )
    expect(error).toMatchObject({ resource, reason: 'redirect', code: 'network' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(fetchStub).toHaveBeenCalledOnce()
    expect(error.message).not.toContain('secret')
  })

  it.each([cdn, 'https://evil.example/package.tgz', mirror])(
    'rejects every CDN second redirect to %s',
    async (location) => {
      const second = redirect(location)
      const cancel = vi.spyOn(second.body!, 'cancel')
      fetchStub.mockResolvedValueOnce(redirect(cdn)).mockResolvedValueOnce(second)
      expect(
        await failure(createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror))
      ).toMatchObject({
        resource: 'tarball',
        reason: 'redirect',
        code: 'network'
      })
      expect(fetchStub.mock.calls.map(([url]) => url)).toEqual([mirror, cdn])
      expect(cancel).toHaveBeenCalledOnce()
    }
  )

  it('resolves protocol-relative CDN Location before exact-origin validation', async () => {
    fetchStub
      .mockResolvedValueOnce(redirect('//cdn.npmmirror.com/packages/demo.tgz'))
      .mockResolvedValueOnce(new Response('ok'))
    await createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror)
    expect(fetchStub.mock.calls[1]![0]).toBe('https://cdn.npmmirror.com/packages/demo.tgz')
  })

  it.each([301, 302, 303, 307, 308])('allows a supported %i first-hop redirect', async (status) => {
    fetchStub.mockResolvedValueOnce(redirect(cdn, status)).mockResolvedValueOnce(new Response('ok'))
    await expect(createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror)).resolves.toEqual(
      Buffer.from('ok')
    )
    expect(fetchStub.mock.calls.map(([url]) => url)).toEqual([mirror, cdn])
  })

  it.each([300, 304, 305, 306, 399])(
    'rejects unsupported %i even with a valid CDN Location',
    async (status) => {
      fetchStub
        .mockResolvedValueOnce(new Response(null, { status, headers: { location: cdn } }))
        .mockResolvedValueOnce(new Response('unexpected CDN body'))
      expect(
        await failure(createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror))
      ).toMatchObject({
        resource: 'tarball',
        reason: 'redirect',
        code: 'network'
      })
      expect(fetchStub).toHaveBeenCalledExactlyOnceWith(mirror, expect.any(Object))
    }
  )

  const unsafeLocations = [
    'http://cdn.npmmirror.com/package.tgz',
    'file:///package.tgz',
    'data:text/plain,tarball',
    'javascript:alert(1)',
    'https://cdn.npmmirror.com:444/package.tgz',
    'https://user:secret@cdn.npmmirror.com/package.tgz',
    'https://@cdn.npmmirror.com/package.tgz',
    'https://cdn.npmmirror.com/package.tgz#secret',
    'https://cdn.npmmirror.com/package.tgz#',
    'https://cdn.npmmirror.com.evil.example/package.tgz',
    'https://sub.cdn.npmmirror.com/package.tgz',
    'https://127.0.0.1/package.tgz',
    'https://cdn.npmmirror.com\\evil/package.tgz',
    'https://cdn.npmmirror.com/\npackage.tgz',
    'https://cdn.npmmirror.com/\u0000package.tgz',
    `https://cdn.npmmirror.com/${'x'.repeat(8192)}`,
    '/same-origin-package.tgz',
    ''
  ]

  it.each(unsafeLocations)(
    'rejects unsafe Location %# without requesting its target',
    async (location) => {
      const response = responseWithLocation(location)
      const cancel = vi.spyOn(response.body!, 'cancel')
      fetchStub.mockResolvedValue(response)
      expect(
        await failure(createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror))
      ).toMatchObject({
        resource: 'tarball',
        reason: 'redirect',
        code: 'network'
      })
      expect(fetchStub).toHaveBeenCalledExactlyOnceWith(mirror, expect.any(Object))
      expect(cancel).toHaveBeenCalledOnce()
    }
  )

  it('rejects a missing Location and releases the response', async () => {
    const response = redirect(null)
    const cancel = vi.spyOn(response.body!, 'cancel')
    fetchStub.mockResolvedValue(response)
    expect(
      await failure(createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror))
    ).toMatchObject({
      reason: 'redirect'
    })
    expect(fetchStub).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    cdn,
    npm,
    'http://registry.npmmirror.com/package.tgz',
    'https://registry.npmmirror.com:444/package.tgz',
    'https://user:secret@registry.npmmirror.com/package.tgz',
    'https://@registry.npmmirror.com/package.tgz',
    'https://registry.npmmirror.com/package.tgz#secret',
    'https://registry.npmmirror.com/package.tgz#',
    'https://registry.npmmirror.com.evil.example/package.tgz',
    'https://registry.npmmirror.com/\npackage.tgz',
    'https://registry.npmmirror.com\\package.tgz',
    `https://registry.npmmirror.com/${'x'.repeat(8192)}`,
    '/package.tgz'
  ])('rejects unsafe initial URL %# with zero requests', async (url) => {
    const fetcher = createRegistryArtifactFetcher('npmmirror')
    for (const promise of [fetcher.fetchBytes(url), fetcher.fetchJson(url)]) {
      expect(await failure(promise)).toMatchObject({ reason: 'redirect', status: null })
    }
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('does not expose raw network errors, cause, request URL or query secrets', async () => {
    fetchStub.mockRejectedValue(
      new Error('authorization=secret', { cause: new Error('cookie=secret') })
    )
    const error = await failure(
      createRegistryArtifactFetcher('npmmirror').fetchBytes(`${mirror}?token=secret`)
    )
    expect(error).toMatchObject({
      resource: 'tarball',
      reason: 'network',
      code: 'network',
      status: null
    })
    expect(error).not.toHaveProperty('cause')
    expect(error).not.toHaveProperty('rawError')
    expect(`${error.message} ${JSON.stringify(error)} ${error.stack}`).not.toMatch(/secret|https:/)
  })

  it('preserves HTTP 404 for fetchVersionManifest not-found handling', async () => {
    fetchStub.mockImplementation(async () => new Response('secret', { status: 404 }))
    const fetcher = createRegistryArtifactFetcher('npmmirror')
    const error = await failure(fetcher.fetchJson(metadata))
    expect(error).toMatchObject({ resource: 'metadata', reason: 'http', code: 'http', status: 404 })
    expect(error.message).toContain('404')
    expect(error.message).not.toContain('secret')
    await expect(fetchVersionManifest(fetcher, 'npmmirror', 'demo', '1.0.0')).rejects.toMatchObject(
      {
        code: 'not-found'
      }
    )
  })

  it('classifies invalid metadata JSON separately without exposing content', async () => {
    fetchStub.mockResolvedValue(new Response('secret invalid JSON'))
    const error = await failure(createRegistryArtifactFetcher('npmmirror').fetchJson(metadata))
    expect(error).toMatchObject({ resource: 'metadata', reason: 'parse', code: 'parse' })
    expect(error.message).not.toContain('secret')
  })

  it.each(['metadata', 'tarball'] as const)(
    'caps default %s declared body size',
    async (resource) => {
      const maximum =
        resource === 'metadata' ? SECURITY_LIMITS.maxManifestBytes : SECURITY_LIMITS.maxTarballBytes
      const response = new Response('small body', {
        headers: { 'content-length': String(maximum + 1) }
      })
      const cancel = vi.spyOn(response.body!, 'cancel')
      fetchStub.mockResolvedValue(response)
      const fetcher = createRegistryArtifactFetcher('npmmirror')
      const error = await failure(
        resource === 'metadata' ? fetcher.fetchJson(metadata) : fetcher.fetchBytes(mirror)
      )
      expect(error).toMatchObject({ resource, reason: 'too-large', code: 'too-large' })
      expect(cancel).toHaveBeenCalledOnce()
    }
  )

  it.each(['metadata', 'tarball'] as const)(
    'enforces smaller %s limits on actual body and cleans up',
    async (resource) => {
      const cancel = vi.fn()
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(5))
          },
          cancel
        })
      )
      fetchStub.mockResolvedValue(response)
      const fetcher = createRegistryArtifactFetcher('npmmirror')
      const error = await failure(
        resource === 'metadata'
          ? fetcher.fetchJson(metadata, { maxBytes: 4 })
          : fetcher.fetchBytes(mirror, { maxBytes: 4 })
      )
      expect(error).toMatchObject({ resource, reason: 'too-large', code: 'too-large' })
      expect(cancel).toHaveBeenCalledOnce()
      expect(response.body!.locked).toBe(false)
    }
  )

  it('never lets a larger caller limit raise the tarball hard cap', async () => {
    fetchStub.mockResolvedValue(
      new Response('', {
        headers: { 'content-length': String(SECURITY_LIMITS.maxTarballBytes + 1) }
      })
    )
    expect(
      await failure(
        createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror, {
          maxBytes: SECURITY_LIMITS.maxTarballBytes * 2
        })
      )
    ).toMatchObject({ reason: 'too-large' })
  })

  it('preserves an explicit packument budget but caps it at the existing hard limit', async () => {
    const body = JSON.stringify({ data: 'x'.repeat(SECURITY_LIMITS.maxManifestBytes) })
    fetchStub.mockResolvedValueOnce(new Response(body))
    await expect(
      createRegistryArtifactFetcher('npmmirror').fetchJson(metadata, {
        maxBytes: SECURITY_LIMITS.maxPackumentBytes
      })
    ).resolves.toHaveProperty('data')
    fetchStub.mockResolvedValueOnce(
      new Response('', {
        headers: { 'content-length': String(SECURITY_LIMITS.maxPackumentBytes + 1) }
      })
    )
    expect(
      await failure(
        createRegistryArtifactFetcher('npmmirror').fetchJson(metadata, {
          maxBytes: SECURITY_LIMITS.maxPackumentBytes * 2
        })
      )
    ).toMatchObject({ resource: 'metadata', reason: 'too-large' })
  })

  it.each([NaN, Infinity, -Infinity, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '4', false])(
    'rejects invalid maxBytes %# before making any request',
    async (maxBytes) => {
      const fetcher = createRegistryArtifactFetcher('npmmirror')
      for (const resource of ['metadata', 'tarball'] as const) {
        fetchStub.mockResolvedValueOnce(new Response('body'))
        const error = await failure(
          resource === 'metadata'
            ? fetcher.fetchJson(metadata, { maxBytes: maxBytes as number })
            : fetcher.fetchBytes(mirror, { maxBytes: maxBytes as number })
        )
        expect(error).toMatchObject({ resource, reason: 'too-large', code: 'too-large' })
      }
      expect(fetchStub).not.toHaveBeenCalled()
    }
  )

  it.each([NaN, Infinity, -Infinity, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '4', false])(
    'rejects invalid timeoutMs %# as a safe timeout classification with zero requests',
    async (timeoutMs) => {
      const fetcher = createRegistryArtifactFetcher('npmmirror')
      for (const resource of ['metadata', 'tarball'] as const) {
        const error = await failure(
          resource === 'metadata'
            ? fetcher.fetchJson(metadata, { timeoutMs: timeoutMs as number })
            : fetcher.fetchBytes(mirror, { timeoutMs: timeoutMs as number })
        )
        expect(error).toMatchObject({ resource, reason: 'timeout', code: 'timeout' })
        expect(error).not.toHaveProperty('cause')
      }
      expect(fetchStub).not.toHaveBeenCalled()
    }
  )

  it('caps an oversized valid timeout at the existing request deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    fetchStub.mockResolvedValue(new Response('ok'))
    await createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror, {
      timeoutMs: Number.MAX_SAFE_INTEGER
    })
    expect(timeout).toHaveBeenCalledExactlyOnceWith(SECURITY_LIMITS.requestTimeoutMs)
  })

  it('classifies body read failure and attempts cleanup without leaking the raw error', async () => {
    const response = new Response('unused')
    vi.spyOn(response.body!, 'getReader').mockReturnValue({
      read: vi.fn().mockRejectedValue(new Error('secret body error')),
      releaseLock: vi.fn()
    } as unknown as ReadableStreamDefaultReader<Uint8Array>)
    const cancel = vi.spyOn(response.body!, 'cancel').mockRejectedValue(new Error('secret cleanup'))
    fetchStub.mockResolvedValue(response)
    const error = await failure(createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror))
    expect(error).toMatchObject({ resource: 'tarball', reason: 'read', code: 'network' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(error.message).not.toContain('secret')
  })

  it.each(['metadata', 'tarball'] as const)(
    'covers %s body timeout with the request deadline',
    async (resource) => {
      const timeout = fakeDeadlines()
      fetchStub.mockImplementation(async (_url, init) => abortingBody(init!.signal!))
      const fetcher = createRegistryArtifactFetcher('npmmirror')
      const result = failure(
        resource === 'metadata'
          ? fetcher.fetchJson(metadata, { timeoutMs: 20 })
          : fetcher.fetchBytes(mirror, { timeoutMs: 20 })
      )
      await vi.advanceTimersByTimeAsync(20)
      const error = await result
      expect(error).toMatchObject({ resource, reason: 'timeout', code: 'timeout' })
      expect(error.message).not.toContain('secret')
      expect(timeout).toHaveBeenCalledExactlyOnceWith(20)
    }
  )

  it('does not reset the deadline between redirect and final body', async () => {
    const timeout = fakeDeadlines()
    fetchStub
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 15))
        return redirect(cdn)
      })
      .mockImplementationOnce(async (_url, init) => abortingBody(init!.signal!))
    const result = failure(
      createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror, { timeoutMs: 20 })
    )
    await vi.advanceTimersByTimeAsync(15)
    expect(fetchStub).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5)
    expect(await result).toMatchObject({ reason: 'timeout' })
    expect(timeout).toHaveBeenCalledExactlyOnceWith(20)
    expect(fetchStub.mock.calls[1]![1]!.signal).toBe(fetchStub.mock.calls[0]![1]!.signal)
  })

  it('uses signal.aborted rather than the error name for request timeout classification', async () => {
    fakeDeadlines()
    fetchStub.mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener(
            'abort',
            () => reject(new Error('secret native fetch interruption')),
            { once: true }
          )
        })
    )
    const result = failure(
      createRegistryArtifactFetcher('npmmirror').fetchBytes(mirror, { timeoutMs: 20 })
    )
    await vi.advanceTimersByTimeAsync(20)
    expect(await result).toMatchObject({ reason: 'timeout', code: 'timeout' })
  })
})

describe('RegistryArtifactFetchError', () => {
  it.each(['network', 'timeout', 'redirect', 'http', 'too-large', 'parse', 'read'] as const)(
    'maps %s to the compatible SecurityFetchError code',
    (reason) => {
      const error = new RegistryArtifactFetchError('metadata', reason)
      expect(error.code).toBe(reason === 'redirect' || reason === 'read' ? 'network' : reason)
      expect(error.status).toBeNull()
      expect(error.name).toBe('RegistryArtifactFetchError')
      expect(error).not.toHaveProperty('cause')
    }
  )
})
