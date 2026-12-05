import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPluginArtifactPreparer } from './plugin-artifacts'
import { pluginMessage } from './plugin-messages'
import {
  createPluginSecurityChecker,
  verifyArtifactIntegrity,
  verifyArtifactStructure
} from './plugin-security'
import type { SecurityFetcher } from './plugin-security/net'

const input = { name: 'demo-plugin', version: '1.0.0', registry: 'npmjs' as const }
const spec = `${input.name}@${input.version}`
const tarballUrl = 'https://registry.npmjs.org/demo-plugin/-/demo-plugin-1.0.0.tgz'

interface RawEntry {
  path: string
  data?: string | Buffer
  type?: string
  link?: string
}

function tarEntry({ path, data = '', type = '0', link = '' }: RawEntry): Buffer {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const header = Buffer.alloc(512)
  header.write(path, 0, 100, 'utf8')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.fill(32, 148, 156)
  header.write(type, 156, 'ascii')
  header.write(link, 157, 100, 'utf8')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return Buffer.concat([header, payload, Buffer.alloc((512 - (payload.length % 512)) % 512)])
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  let length = Buffer.byteLength(body) + 1
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body)
  }
  return `${length}${body}`
}

function pax(records: Array<[string, string]>, type = 'x'): RawEntry {
  return {
    path: 'package/PaxHeader',
    type,
    data: records.map(([key, value]) => paxRecord(key, value)).join('')
  }
}

function rawTar(extra: RawEntry[], endBytes = 1024): Buffer {
  return Buffer.concat([
    tarEntry({ path: 'package/package.json', data: JSON.stringify(input) }),
    ...extra.map(tarEntry),
    Buffer.alloc(endBytes)
  ])
}

function documentPair(size: number, index = 0, type = '0'): RawEntry[] {
  return [
    pax([
      ['path', `package/docs/中文说明-${index}.md`],
      ['mtime', '123.456'],
      ['size', String(size)]
    ]),
    { path: `package/docs/short-${index}.md`, type, data: Buffer.alloc(size, 97) }
  ]
}

function fixture(bytes: Buffer) {
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const manifest = {
    ...input,
    dist: {
      tarball: tarballUrl,
      integrity,
      shasum: null,
      unpackedSize: null,
      fileCount: null,
      hasProvenance: false,
      hasSignatures: false
    }
  }
  const fetcher: SecurityFetcher = {
    fetchJson: vi.fn(async (url) => (url.endsWith('/1.0.0') ? manifest : {})),
    fetchBytes: vi.fn(async () => bytes),
    postJson: vi.fn(async () => ({ vulns: [] }))
  }
  return { fetcher, integrity, manifest }
}

function expectRejected(raw: Buffer, message: string): void {
  const bytes = gzipSync(raw)
  expect(() => verifyArtifactIntegrity(bytes, fixture(bytes).manifest.dist)).not.toThrow()
  expect(() => verifyArtifactStructure(bytes, input.name, input.version)).toThrow(message)
}

const ownedRoots: Array<{ path: string; parent: string; dev: number; ino: number; uid: number }> =
  []

async function isolatedRoot(): Promise<string> {
  const parent = await realpath(tmpdir())
  const path = await realpath(await mkdtemp(join(parent, 'dsh-plugin-pax-size-test-')))
  const stat = await lstat(path)
  ownedRoots.push({ path, parent, dev: stat.dev, ino: stat.ino, uid: stat.uid })
  return path
}

afterEach(async () => {
  for (const owned of ownedRoots.splice(0)) {
    const target = resolve(owned.path)
    const stat = await lstat(target)
    if (
      target !== owned.path ||
      dirname(target) !== owned.parent ||
      !basename(target).startsWith('dsh-plugin-pax-size-test-') ||
      (await realpath(target)) !== target ||
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.dev !== owned.dev ||
      stat.ino !== owned.ino ||
      stat.uid !== owned.uid
    ) {
      throw new Error('refuse cleanup outside owned isolated PAX test root')
    }
    await rm(target, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

describe('redundant per-entry PAX size', () => {
  it.each(
    [
      { label: 'zero-sized file', entries: documentPair(0) },
      { label: 'one-byte file', entries: documentPair(1) },
      { label: '512-byte file', entries: documentPair(512) },
      { label: '513-byte file', entries: documentPair(513) },
      { label: 'NUL file type', entries: documentPair(0, 0, '\0') },
      { label: 'consecutive pairs', entries: [...documentPair(0), ...documentPair(513, 1)] }
    ].flatMap((testCase) => [false, true].map((warm) => ({ ...testCase, warm })))
  )(
    'accepts Chinese path, mtime and matching size: $label (warm=$warm)',
    async ({ entries, warm }) => {
      const bytes = gzipSync(rawTar(entries))
      expect(() => verifyArtifactStructure(bytes, input.name, input.version)).not.toThrow()
      const { fetcher, integrity } = fixture(bytes)
      const checker = warm ? createPluginSecurityChecker({ fetcher }) : undefined
      if (checker) {
        await checker.check({ spec, registry: input.registry, installed: [] })
        expect(checker.peekArtifact?.(spec, input.registry)).toEqual({ bytes, integrity })
        expect(fetcher.fetchBytes).toHaveBeenCalledTimes(1)
      }

      const dataRoot = await isolatedRoot()
      const artifact = await createPluginArtifactPreparer({ dataRoot, fetcher, checker }).prepare(
        input
      )
      expect(await readFile(artifact.path)).toEqual(bytes)
      expect(artifact.integrity).toBe(integrity)
      expect(fetcher.fetchBytes).toHaveBeenCalledTimes(1)
      expect(
        vi.mocked(fetcher.fetchJson).mock.calls.filter(([url]) => url.endsWith('/1.0.0'))
      ).toHaveLength(warm ? 2 : 1)
      await artifact.dispose()
      expect(await readdir(join(dataRoot, 'plugin-artifacts'))).toEqual([])
    }
  )

  it.each([
    { paxSize: '1', rawSize: 2 },
    { paxSize: '511', rawSize: 512 },
    { paxSize: '512', rawSize: 513 }
  ])('rejects actual size override $paxSize versus $rawSize', ({ paxSize, rawSize }) => {
    expectRejected(
      rawTar([pax([['size', paxSize]]), { path: 'package/file.txt', data: Buffer.alloc(rawSize) }]),
      pluginMessage('main.plugin.artifact.unsafePaxOverride')
    )
  })

  it.each([
    { value: '', size: 0 },
    { value: '00', size: 0 },
    { value: '+1', size: 1 },
    { value: '-0', size: 0 },
    { value: '-1', size: 0 },
    { value: '1.0', size: 1 },
    { value: '1e3', size: 1000 },
    { value: ' 1', size: 1 },
    { value: '1 ', size: 1 },
    { value: '1\n', size: 1 },
    { value: '1\r', size: 1 },
    { value: '1\r\n', size: 1 },
    { value: 'NaN', size: 0 },
    { value: 'Infinity', size: 0 },
    { value: '9007199254740992', size: 0 }
  ])('rejects noncanonical or unsafe size $value', ({ value, size }) => {
    expectRejected(
      rawTar([pax([['size', value]]), { path: 'package/file.txt', data: Buffer.alloc(size) }]),
      pluginMessage('main.plugin.artifact.unsafePaxOverride')
    )
  })

  it('rejects duplicate size even when both values match', () => {
    expectRejected(
      rawTar([
        pax([
          ['size', '0'],
          ['size', '0']
        ]),
        { path: 'package/file.txt' }
      ]),
      pluginMessage('main.plugin.artifact.unsafePaxOverride')
    )
  })

  it.each(['0', ''])('rejects global size including deletion semantics: %s', (value) => {
    expectRejected(
      rawTar([pax([['size', value]], 'g'), { path: 'package/file.txt' }]),
      pluginMessage('main.plugin.artifact.unsafePaxOverride')
    )
  })

  it.each(['x', 'g', 'L', 'K', '5', '1', '2', 'z'])(
    'does not propagate matching zero size across type %s',
    (type) => {
      expectRejected(
        rawTar([
          pax([['size', '0']]),
          { path: 'package/intermediate', type },
          { path: 'package/file.txt', data: 'ok' }
        ]),
        pluginMessage('main.plugin.artifact.unsafePaxOverride')
      )
    }
  )

  it.each([0, 1024])('rejects dangling zero size with %s end bytes', (endBytes) => {
    expectRejected(
      rawTar([pax([['size', '0']])], endBytes),
      pluginMessage('main.plugin.artifact.unsafePaxOverride')
    )
  })

  it('does not permit linkpath alongside a redundant size', () => {
    expectRejected(
      rawTar([
        pax([
          ['size', '0'],
          ['linkpath', 'package/target.txt']
        ]),
        { path: 'package/file.txt' }
      ]),
      pluginMessage('main.plugin.artifact.unsafePaxOverride')
    )
  })

  it('still verifies the following raw header checksum', () => {
    const raw = rawTar(documentPair(2))
    const header = raw.indexOf(Buffer.from('package/docs/short-0.md'))
    expect(header).toBeGreaterThan(0)
    raw[header + 10] = raw[header + 10]! ^ 1
    expectRejected(raw, pluginMessage('main.plugin.artifact.invalidChecksum'))
  })

  it('still rejects truncated payload and incomplete end markers', () => {
    const raw = rawTar(documentPair(2))
    const header = raw.indexOf(Buffer.from('package/docs/short-0.md'))
    expect(header).toBeGreaterThan(0)
    expectRejected(
      raw.subarray(0, header + 512 + 1),
      pluginMessage('main.plugin.artifact.truncated')
    )
    expectRejected(
      rawTar(documentPair(0), 512),
      pluginMessage('main.plugin.artifact.invalidEndMarker')
    )
  })

  it('does not mask duplicate paths or unsafe Chinese PAX paths', () => {
    expectRejected(
      rawTar([...documentPair(0), ...documentPair(0)]),
      pluginMessage('main.plugin.artifact.unsafeStructure')
    )
    expectRejected(
      rawTar([
        pax([
          ['path', 'package/docs/../逃逸.md'],
          ['size', '0']
        ]),
        { path: 'package/file.txt' }
      ]),
      pluginMessage('main.plugin.artifact.unsafeStructure')
    )
  })
})
