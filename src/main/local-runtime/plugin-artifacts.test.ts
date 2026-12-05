import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import {
  mkdtemp,
  readFile,
  readdir,
  lstat,
  rm,
  symlink,
  writeFile,
  rename,
  realpath
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPluginArtifactPreparer } from './plugin-artifacts'
import { createPluginSecurityChecker } from './plugin-security'
import { SecurityFetchError, type SecurityFetcher } from './plugin-security/net'
import { wrap } from '../ipc/ipc-utils'

function tarball(
  name = 'demo-plugin',
  version = '1.0.0',
  extra: Array<{ path: string; data?: string; type?: string; link?: string }> = []
): Buffer {
  const files = [
    { path: 'package/package.json', data: JSON.stringify({ name, version }) },
    ...extra
  ]
  const parts: Buffer[] = []
  for (const file of files) {
    const data = Buffer.from(file.data ?? '')
    const header = Buffer.alloc(512)
    header.write(file.path, 0, 100, 'utf8')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
    header.fill(32, 148, 156)
    header.write(file.type ?? '0', 156, 'ascii')
    if (file.link !== undefined) header.write(file.link, 157, 100, 'utf8')
    header.write('ustar\0', 257, 'ascii')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    parts.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}

function proof(bytes: Buffer, algorithm = 'sha512'): string {
  return `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  let length = Buffer.byteLength(body) + 1
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body)
  }
  return `${length}${body}`
}

const input = { name: 'demo-plugin', version: '1.0.0', registry: 'npmjs' as const }
const url = 'https://registry.npmjs.org/demo-plugin/-/demo-plugin-1.0.0.tgz'
const mirrorMetadataUrl = 'https://registry.npmmirror.com/demo-plugin/1.0.0'
const mirrorTarballUrl = 'https://registry.npmmirror.com/demo-plugin/-/demo-plugin-1.0.0.tgz'
const unsafeMirrorUrls = [
  { label: 'empty userinfo', source: mirrorTarballUrl.replace('https://', 'https://@') },
  { label: 'line feed', source: mirrorTarballUrl.replace('/-/', '/\n-/') },
  { label: 'backslash', source: mirrorTarballUrl.replace('/demo-plugin/', '\\demo-plugin/') },
  { label: 'empty fragment', source: `${mirrorTarballUrl}#` },
  { label: 'fragment', source: `${mirrorTarballUrl}#fragment` },
  { label: 'oversized URL', source: `${mirrorTarballUrl}?padding=${'x'.repeat(8192)}` },
  { label: 'C1 control', source: `${mirrorTarballUrl}\u0085` },
  { label: 'DEL control', source: `${mirrorTarballUrl}\u007f` }
]

function fixture(bytes = tarball()) {
  const manifest = {
    name: input.name,
    version: input.version,
    dist: { tarball: url, integrity: proof(bytes), shasum: null as string | null }
  }
  const fetcher: SecurityFetcher = {
    fetchJson: vi.fn(async (requestUrl) => (requestUrl.endsWith('/1.0.0') ? manifest : {})),
    fetchBytes: vi.fn(async () => bytes),
    postJson: vi.fn(async () => ({ vulns: [] }))
  }
  return { manifest, fetcher, bytes }
}

let dataRoot: string
beforeEach(async () => {
  dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-plugin-artifacts-test-')))
})
afterEach(async () => {
  const target = resolve(dataRoot)
  const allowed = await realpath(tmpdir())
  if (
    dirname(target) !== allowed ||
    !target.startsWith(join(allowed, 'dsh-plugin-artifacts-test-'))
  ) {
    throw new Error('refuse cleanup outside isolated artifact test root')
  }
  await rm(target, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function expectNoArtifacts(): Promise<void> {
  const directories = await readdir(join(dataRoot, 'plugin-artifacts')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    }
  )
  expect(directories).toEqual([])
}

describe('createPluginArtifactPreparer', () => {
  it('验证后只写隔离自有目录，包体 0600、目录 0700，dispose 幂等', async () => {
    const { fetcher, bytes } = fixture()
    const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    expect(dirname(dirname(artifact.path))).toBe(join(dataRoot, 'plugin-artifacts'))
    expect(basename(artifact.path)).toBe('package.tgz')
    expect(await readFile(artifact.path)).toEqual(bytes)
    expect(artifact.integrity).toBe(proof(bytes))
    // Windows 没有 POSIX 权限位，写出的 0o600/0o700 读回来是 0o666/0o777。
    if (process.platform !== 'win32') {
      expect((await lstat(artifact.path)).mode & 0o777).toBe(0o600)
      expect((await lstat(dirname(artifact.path))).mode & 0o777).toBe(0o700)
    }
    expect(await readdir(dataRoot)).toEqual(['plugin-artifacts'])
    await Promise.all([artifact.dispose(), artifact.dispose()])
    await artifact.dispose()
    await expectNoArtifacts()
  })

  it('默认网络取数手动校验重定向，并对 manifest 与 tarball 使用独立预算', async () => {
    const { manifest, bytes } = fixture()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
      return String(request).endsWith('/1.0.0')
        ? new Response(JSON.stringify(manifest))
        : new Response(new Uint8Array(bytes))
    })
    const artifact = await createPluginArtifactPreparer({ dataRoot }).prepare(input)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.redirect).toBe('manual')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    }
    await artifact.dispose()
  })

  it.each([false, true])('npmmirror 单跳官方 CDN 准备包体，安全缓存启用=%s', async (warm) => {
    const { manifest, bytes } = fixture()
    const mirrorInput = { ...input, registry: 'npmmirror' as const }
    const metadataUrl = 'https://registry.npmmirror.com/demo-plugin/1.0.0'
    const tarballUrl = 'https://registry.npmmirror.com/demo-plugin/-/demo-plugin-1.0.0.tgz'
    const cdnUrl = 'https://cdn.npmmirror.com/packages/demo-plugin/1.0.0/demo-plugin-1.0.0.tgz'
    manifest.dist.tarball = tarballUrl
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
      const target = String(request)
      if (target === metadataUrl) return new Response(JSON.stringify(manifest))
      if (target === tarballUrl)
        return new Response(null, { status: 302, headers: { location: cdnUrl } })
      if (target === cdnUrl) return new Response(new Uint8Array(bytes))
      return new Response('{}')
    })
    const checker = warm ? createPluginSecurityChecker() : undefined
    if (checker) {
      await checker.check({ spec: 'demo-plugin@1.0.0', registry: 'npmmirror', installed: [] })
      expect(checker.peekArtifact?.('demo-plugin@1.0.0', 'npmmirror')).toMatchObject({
        bytes,
        integrity: proof(bytes)
      })
    }
    const artifact = await createPluginArtifactPreparer({ dataRoot, checker }).prepare(mirrorInput)
    expect(await readFile(artifact.path)).toEqual(bytes)
    expect(artifact.integrity).toBe(proof(bytes))
    expect(fetchMock.mock.calls.filter(([target]) => String(target) === metadataUrl)).toHaveLength(
      warm ? 2 : 1
    )
    for (const target of [tarballUrl, cdnUrl]) {
      expect(fetchMock.mock.calls.filter(([request]) => String(request) === target)).toHaveLength(1)
    }
    await artifact.dispose()
  })

  it.each(unsafeMirrorUrls)(
    '安全检查在 URL 规范化前拒绝 $label，不缓存或请求包体',
    async ({ source }) => {
      const { manifest, bytes } = fixture()
      manifest.dist.tarball = source
      const candidate = new URL(source).href
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
        const target = String(request)
        if (target === mirrorMetadataUrl) return new Response(JSON.stringify(manifest))
        if (target === candidate) return new Response(new Uint8Array(bytes))
        return new Response('{}')
      })
      const checker = createPluginSecurityChecker()
      const report = await checker.check({
        spec: 'demo-plugin@1.0.0',
        registry: 'npmmirror',
        installed: []
      })
      expect(report.verdict).toBe('unavailable')
      expect(checker.peekArtifact?.('demo-plugin@1.0.0', 'npmmirror')).toBeNull()
      expect(fetchMock.mock.calls.some(([target]) => String(target) === candidate)).toBe(false)
      await expectNoArtifacts()
    }
  )

  it.each(
    unsafeMirrorUrls.flatMap(({ label, source }) =>
      [false, true].map((warm) => ({ label, source, warm }))
    )
  )('fresh 原始包体 URL 拒绝 $label，热缓存=$warm', async ({ source, warm }) => {
    const { manifest, bytes } = fixture()
    manifest.dist.tarball = mirrorTarballUrl
    const candidate = new URL(source).href
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
      const target = String(request)
      if (target === mirrorMetadataUrl) return new Response(JSON.stringify(manifest))
      if (target === mirrorTarballUrl || target === candidate)
        return new Response(new Uint8Array(bytes))
      return new Response('{}')
    })
    const checker = warm ? createPluginSecurityChecker() : undefined
    if (checker) {
      await checker.check({ spec: 'demo-plugin@1.0.0', registry: 'npmmirror', installed: [] })
      expect(checker.peekArtifact?.('demo-plugin@1.0.0', 'npmmirror')).not.toBeNull()
    }
    manifest.dist.tarball = source
    const before = fetchMock.mock.calls.length
    await expect(
      createPluginArtifactPreparer({ dataRoot, checker }).prepare({
        ...input,
        registry: 'npmmirror'
      })
    ).rejects.toMatchObject({ code: 'invalid-input' })
    const calls = fetchMock.mock.calls.slice(before)
    expect(calls).toHaveLength(1)
    expect(String(calls[0]?.[0])).toBe(mirrorMetadataUrl)
    await expectNoArtifacts()
  })

  it.each([null, {}, { name: 42, version: input.version, dist: null }])(
    '合法 JSON 的无效版本元数据被分类为 parse，而不是网络失败：%j',
    async (metadata) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(metadata)))
      const reply = await wrap(() => createPluginArtifactPreparer({ dataRoot }).prepare(input))
      expect(reply).toMatchObject({
        ok: false,
        code: 'io-error',
        message: expect.stringContaining('无法解析')
      })
      expect(JSON.stringify(reply)).not.toContain('网络连接失败')
      await expectNoArtifacts()
    }
  )

  it.each(['metadata', 'tarball'])(
    '未知 %s 取数代码异常保持原错误，不伪装成网络故障',
    async (stage) => {
      const { fetcher } = fixture()
      const failure = new Error('unexpected programming failure')
      if (stage === 'metadata') vi.mocked(fetcher.fetchJson).mockRejectedValueOnce(failure)
      else vi.mocked(fetcher.fetchBytes).mockRejectedValueOnce(failure)
      await expect(createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)).rejects.toBe(
        failure
      )
      await expectNoArtifacts()
    }
  )

  it.each(['metadata', 'tarball'])(
    '%s 取数失败同时收到取消时，取消优先且无临时包',
    async (stage) => {
      const { fetcher } = fixture()
      const controller = new AbortController()
      const reject = async () => {
        controller.abort()
        throw new SecurityFetchError('network', 'private upstream details')
      }
      if (stage === 'metadata') vi.mocked(fetcher.fetchJson).mockImplementationOnce(reject)
      else vi.mocked(fetcher.fetchBytes).mockImplementationOnce(reject)
      await expect(
        createPluginArtifactPreparer({ dataRoot, fetcher }).prepare({
          ...input,
          signal: controller.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' })
      await expectNoArtifacts()
    }
  )

  it.each([
    { tarball: false, resource: '版本元数据' },
    { tarball: true, resource: '插件包体' }
  ])('默认取数失败在 IPC 显示 $resource 的安全 I/O 提示', async ({ tarball, resource }) => {
    const { manifest } = fixture()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
      if (tarball && String(request).endsWith('/1.0.0')) {
        return new Response(JSON.stringify(manifest))
      }
      throw new TypeError('fetch failed: sensitive-detail', {
        cause: new Error('private upstream details')
      })
    })
    const reply = await wrap(() => createPluginArtifactPreparer({ dataRoot }).prepare(input))
    expect(reply).toMatchObject({ ok: false, code: 'io-error' })
    expect(JSON.stringify(reply)).toContain(resource)
    expect(JSON.stringify(reply)).toContain('网络连接失败')
    expect(JSON.stringify(reply)).not.toMatch(/sensitive-detail|private upstream|内部错误/)
    await expectNoArtifacts()
  })

  it('默认 npmjs 下载拒绝 CDN 跳转，不向拒绝目标发请求', async () => {
    const { manifest } = fixture()
    const forbidden = 'https://cdn.npmmirror.com/packages/demo-plugin/1.0.0/demo-plugin-1.0.0.tgz'
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (request) =>
        String(request).endsWith('/1.0.0')
          ? new Response(JSON.stringify(manifest))
          : new Response(null, { status: 302, headers: { location: forbidden } })
      )
    await expect(createPluginArtifactPreparer({ dataRoot }).prepare(input)).rejects.toMatchObject({
      code: 'io-error',
      message: expect.stringContaining('不受信任的重定向')
    })
    expect(fetchMock.mock.calls.some(([request]) => String(request) === forbidden)).toBe(false)
    await expectNoArtifacts()
  })

  it('安全检查拒绝非法跳转且不缓存包体，实际准备不能借缓存绕过来源边界', async () => {
    const { manifest } = fixture()
    const mirrorInput = { ...input, registry: 'npmmirror' as const }
    const tarballUrl = 'https://registry.npmmirror.com/demo-plugin/-/demo-plugin-1.0.0.tgz'
    const forbidden = 'https://cdn.npmmirror.com.evil.example/package.tgz'
    manifest.dist.tarball = tarballUrl
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
      const target = String(request)
      if (target.endsWith('/demo-plugin/1.0.0')) return new Response(JSON.stringify(manifest))
      if (target === tarballUrl) {
        return new Response(null, { status: 302, headers: { location: forbidden } })
      }
      return new Response('{}')
    })
    const checker = createPluginSecurityChecker()
    const report = await checker.check({
      spec: 'demo-plugin@1.0.0',
      registry: 'npmmirror',
      installed: []
    })
    expect(report.verdict).toBe('unavailable')
    expect(checker.peekArtifact?.('demo-plugin@1.0.0', 'npmmirror')).toBeNull()
    await expect(
      createPluginArtifactPreparer({ dataRoot, checker }).prepare(mirrorInput)
    ).rejects.toMatchObject({
      code: 'io-error',
      message: expect.stringContaining('不受信任的重定向')
    })
    expect(fetchMock.mock.calls.some(([request]) => String(request) === forbidden)).toBe(false)
    await expectNoArtifacts()
  })

  it('默认网络读取拒绝超限 Content-Length，404 保留 not-found', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024) } })
      )
    await expect(createPluginArtifactPreparer({ dataRoot }).prepare(input)).rejects.toThrow('上限')
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }))
    await expect(createPluginArtifactPreparer({ dataRoot }).prepare(input)).rejects.toMatchObject({
      code: 'not-found'
    })
    await expectNoArtifacts()
  })

  it.each([
    'https://evil.example/package.tgz',
    'http://registry.npmjs.org/package.tgz',
    'https://registry.npmjs.org:8443/package.tgz',
    'https://user:password@registry.npmjs.org/package.tgz',
    'file:/tmp/package.tgz'
  ])('拒绝非所选 HTTPS 同源包体 %s', async (source) => {
    const { fetcher, manifest } = fixture()
    manifest.dist.tarball = source
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow('HTTPS registry')
    expect(fetcher.fetchBytes).not.toHaveBeenCalled()
    await expectNoArtifacts()
  })

  it.each([{ name: 'other-plugin' }, { version: '9.0.0' }])(
    '拒绝 fresh 元数据身份错误 %j',
    async (change) => {
      const { fetcher, manifest } = fixture()
      Object.assign(manifest, change)
      await expect(
        createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
      ).rejects.toThrow('元数据包名或版本')
      expect(fetcher.fetchBytes).not.toHaveBeenCalled()
      await expectNoArtifacts()
    }
  )

  it.each([tarball('other-plugin'), tarball('demo-plugin', '9.0.0')])(
    '拒绝包内身份错误',
    async (bytes) => {
      const { fetcher } = fixture(bytes)
      await expect(
        createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
      ).rejects.toThrow('包名或版本')
      await expectNoArtifacts()
    }
  )

  it.each(['sha512', 'sha256', 'sha1'])('验证合法 %s 证明', async (algorithm) => {
    const { fetcher, manifest, bytes } = fixture()
    manifest.dist.integrity = proof(bytes, algorithm)
    const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    expect(artifact.integrity).toBe(proof(bytes))
    await artifact.dispose()
  })

  it.each(['', 'sha512-bad', 'md5-Zm9v', `sha256-${Buffer.alloc(32).toString('base64')}`])(
    '拒绝缺失、非法、不匹配 hash %s',
    async (integrity) => {
      const { fetcher, manifest } = fixture()
      manifest.dist.integrity = integrity
      await expect(
        createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
      ).rejects.toThrow(/完整性/)
      await expectNoArtifacts()
    }
  )

  it('允许合法公开 shasum，拒绝非法 shasum，即使 SRI 正确', async () => {
    const { fetcher, manifest, bytes } = fixture()
    manifest.dist.integrity = ''
    manifest.dist.shasum = createHash('sha1').update(bytes).digest('hex')
    const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    await artifact.dispose()
    manifest.dist.integrity = proof(bytes)
    manifest.dist.shasum = 'bad'
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow('证明非法')
  })

  it('多项 SRI 采用最强算法，不能以匹配的弱 hash 掩盖强 hash 错误', async () => {
    const { fetcher, manifest, bytes } = fixture()
    manifest.dist.integrity = `${proof(tarball('other-plugin'))} ${proof(bytes, 'sha1')}`
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow('不匹配')
    manifest.dist.integrity = Array.from({ length: 17 }, () => proof(bytes, 'sha1')).join(' ')
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow('超限')
    await expectNoArtifacts()
  })

  it('实际使用安全检查已验证 bytes，仍重新取 fresh manifest，不再次下载包体', async () => {
    const { fetcher, bytes } = fixture()
    const checker = createPluginSecurityChecker({ fetcher })
    await checker.check({
      spec: `${input.name}@${input.version}`,
      registry: input.registry,
      installed: []
    })
    expect(fetcher.fetchBytes).toHaveBeenCalledTimes(1)
    const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher, checker }).prepare(
      input
    )
    expect(fetcher.fetchBytes).toHaveBeenCalledTimes(1)
    expect(await readFile(artifact.path)).toEqual(bytes)
    const manifestCalls = vi
      .mocked(fetcher.fetchJson)
      .mock.calls.filter(([requestUrl]) => requestUrl.endsWith('/1.0.0'))
    expect(manifestCalls).toHaveLength(2)
    await artifact.dispose()
  })

  it('缓存 bytes 与 fresh hash 不匹配就拒绝，不下载替换包掩盖变化', async () => {
    const { fetcher, manifest, bytes } = fixture()
    manifest.dist.integrity = proof(tarball('demo-plugin', '2.0.0'))
    const checker = {
      check: vi.fn(),
      peekArtifact: vi.fn(() => ({ bytes, integrity: proof(bytes) }))
    }
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher, checker }).prepare(input)
    ).rejects.toThrow('不匹配')
    expect(fetcher.fetchBytes).not.toHaveBeenCalled()
    await expectNoArtifacts()
  })

  it.each(
    [
      [{ path: 'package/../../escape', data: 'x' }],
      [{ path: '/absolute', data: 'x' }],
      [{ path: 'C:\\escape', data: 'x' }],
      [{ path: 'package/link', type: '2', link: '../../escape' }],
      [{ path: 'package/package.json', data: '{}' }]
    ].map((extra) => ({ extra }))
  )('安全检查关闭时仍硬拒绝不安全路径或结构', async ({ extra }) => {
    const { fetcher } = fixture(tarball(input.name, input.version, extra))
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow(/不安全/)
    await expectNoArtifacts()
  })

  it('拒绝畸形 gzip，不落盘', async () => {
    const { fetcher } = fixture(Buffer.from('not a gzip'))
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow()
    await expectNoArtifacts()
  })

  it('合法 hash 不掩盖畸形 tar checksum 或结束标记', async () => {
    const raw = gunzipSync(tarball())
    raw[10] = 1
    let fixtureData = fixture(gzipSync(raw))
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher: fixtureData.fetcher }).prepare(input)
    ).rejects.toThrow('校验和')
    fixtureData = fixture(gzipSync(gunzipSync(tarball()).subarray(0, -1024)))
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher: fixtureData.fetcher }).prepare(input)
    ).rejects.toThrow('结束标记')
    await expectNoArtifacts()
  })

  it('接受合法 npm pax timestamp/path metadata，拒绝畸形 pax 和 size 覆盖', async () => {
    const extra = [
      {
        path: 'package/PaxHeader',
        type: 'x',
        data: paxRecord('mtime', '123.456') + paxRecord('path', 'package/long-file.js')
      },
      { path: 'package/short.js', data: 'export const value = 1' }
    ]
    const valid = fixture(tarball(input.name, input.version, extra))
    const artifact = await createPluginArtifactPreparer({
      dataRoot,
      fetcher: valid.fetcher
    }).prepare(input)
    await artifact.dispose()
    for (const metadata of ['99 path=x\n', paxRecord('size', '1')]) {
      const invalid = fixture(
        tarball(input.name, input.version, [
          { path: 'package/PaxHeader', type: 'x', data: metadata }
        ])
      )
      await expect(
        createPluginArtifactPreparer({ dataRoot, fetcher: invalid.fetcher }).prepare(input)
      ).rejects.toThrow('pax')
    }
    await expectNoArtifacts()
  })

  it('防御自定义 fetcher 忽略 30 MiB 上限', async () => {
    const { fetcher } = fixture(Buffer.alloc(30 * 1024 * 1024 + 1))
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow('上限')
    await expectNoArtifacts()
  })

  it('取消前不发请求，网络等待中取消只在返回后生效且无临时包', async () => {
    const { fetcher, bytes } = fixture()
    const canceled = new AbortController()
    canceled.abort()
    const preparer = createPluginArtifactPreparer({ dataRoot, fetcher })
    await expect(preparer.prepare({ ...input, signal: canceled.signal })).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(fetcher.fetchJson).not.toHaveBeenCalled()
    const controller = new AbortController()
    fetcher.fetchBytes = vi.fn(async () => {
      controller.abort()
      return bytes
    })
    await expect(preparer.prepare({ ...input, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    })
    await expectNoArtifacts()
  })

  it('写包体完成时取消会清理自有目录，不留下临时包', async () => {
    const { fetcher } = fixture()
    const controller = new AbortController()
    const originalWrite = fs.writeFile
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await originalWrite(...args)
      // 路径分隔符随平台变，按文件名判断而不是按 '/' 结尾判断。
      if (basename(String(args[0])) === 'package.tgz') controller.abort()
    })
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare({
        ...input,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    await expectNoArtifacts()
  })

  it('dispose 拒绝 ownership marker 被替换', async () => {
    const { fetcher } = fixture()
    const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    await writeFile(join(dirname(artifact.path), '.owner'), 'not-owned')
    await expect(artifact.dispose()).rejects.toThrow('非自有')
    expect(await readFile(artifact.path)).not.toHaveLength(0)
  })

  it('dispose 拒绝临时目录被替换为外部目录链接，不删除目标', async () => {
    const { fetcher } = fixture()
    const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    const directory = dirname(artifact.path)
    const moved = join(dataRoot, 'preserved')
    await rename(directory, moved)
    await symlink(moved, directory)
    await expect(artifact.dispose()).rejects.toThrow('非自有')
    expect(await readFile(join(moved, 'package.tgz'))).not.toHaveLength(0)
  })

  it('拒绝预置的 artifact 根目录链接', async () => {
    const { fetcher } = fixture()
    const target = await mkdtemp(join(dataRoot, 'outside-'))
    await symlink(target, join(dataRoot, 'plugin-artifacts'))
    await expect(
      createPluginArtifactPreparer({ dataRoot, fetcher }).prepare(input)
    ).rejects.toThrow('根目录不安全')
    expect(await readdir(target)).toEqual([])
  })
})
