import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { Server } from 'node:http'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { E2E_DATA_ROOT, e2eDataDir, e2eEnv } from './data-dir'
import { resolveE2ERuntimeRegistry } from '../../src/main/local-runtime/runtime-e2e-registry'
import {
  BUILD_FIXTURE_ID,
  BUILD_FIXTURE_NAME,
  BUILD_FIXTURE_VERSION,
  RUNTIME_FIXTURE_VERSION,
  createRuntimePnpmFixture,
  runtimeFixtureTarball
} from './runtime-pnpm-fixture'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp), writeFile: vi.fn(actual.writeFile) }
})

function archiveFiles(bytes: Buffer): Record<string, string> {
  const tar = gunzipSync(bytes)
  const files: Record<string, string> = {}
  let offset = 0
  while (tar[offset] !== 0) {
    const header = tar.subarray(offset, offset + 512)
    const name = header.subarray(0, 100).toString().split('\0')[0]!
    const size = Number.parseInt(header.subarray(124, 136).toString().split('\0')[0]!, 8)
    expect(header.subarray(257, 263).toString()).toBe('ustar\0')
    expect(header[156]).toBe('0'.charCodeAt(0))
    const checksum = Number.parseInt(header.subarray(148, 154).toString(), 8)
    const sum = header.reduce(
      (total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte),
      0
    )
    expect(checksum).toBe(sum)
    files[name] = tar.subarray(offset + 512, offset + 512 + size).toString()
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

async function verifyTestDirectory(
  path: string,
  identity: { dev: number; ino: number; uid: number }
): Promise<void> {
  const current = await lstat(path)
  if (
    (await realpath(path)) !== path ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino ||
    current.uid !== identity.uid ||
    !current.isDirectory() ||
    current.isSymbolicLink()
  )
    throw new Error('Refuse foreign test directory mutation')
}

describe('isolated runtime pnpm fixture', () => {
  it('serves exact registry identities and safe sha512 tarballs without executing scripts', async () => {
    const fixture = await createRuntimePnpmFixture(e2eDataDir('e2e-runtime-pnpm-fixture-unit'))
    try {
      const registry = resolveE2ERuntimeRegistry({
        dataRoot: fixture.dataDir,
        dataDir: fixture.dataDir,
        projectRoot: process.cwd(),
        packaged: false,
        enabled: true
      })
      expect(registry).toBe(fixture.registry)
      const response = await fetch(`${fixture.registry}@deepseek-ai%2fdsh`)
      expect(response.status).toBe(200)
      const packument = await response.json()
      expect(packument['dist-tags']).toEqual({ latest: RUNTIME_FIXTURE_VERSION })
      const dsh = packument.versions[RUNTIME_FIXTURE_VERSION]
      expect(dsh.name).toBe('@deepseek-ai/dsh')
      expect(
        Object.entries(dsh.dependencies).map(([name, version]) => `${name}@${version}`)
      ).toEqual([BUILD_FIXTURE_ID])
      const body = Buffer.from(await (await fetch(dsh.dist.tarball)).arrayBuffer())
      expect(dsh.dist.integrity).toBe(
        `sha512-${createHash('sha512').update(body).digest('base64')}`
      )
      const files = archiveFiles(body)
      expect(Object.keys(files)).toEqual(['package/package.json', 'package/lib/bin.js'])
      expect(JSON.parse(files['package/package.json']!).scripts).toBeUndefined()
      expect(files['package/lib/bin.js']).toContain("args.includes('--version')")
      expect(() =>
        execFileSync(process.execPath, ['--check'], {
          input: files['package/lib/bin.js'],
          stdio: ['pipe', 'pipe', 'pipe']
        })
      ).not.toThrow()
      const marker = await (
        await fetch(`${fixture.registry}${BUILD_FIXTURE_NAME}/${BUILD_FIXTURE_VERSION}`)
      ).json()
      const markerBody = Buffer.from(await (await fetch(marker.dist.tarball)).arrayBuffer())
      expect(marker.dist.integrity).toBe(
        `sha512-${createHash('sha512').update(markerBody).digest('base64')}`
      )
      const markerFiles = archiveFiles(markerBody)
      expect(Object.keys(markerFiles)).toEqual(['package/package.json', 'package/install.cjs'])
      expect(JSON.parse(markerFiles['package/package.json']!).scripts).toEqual({
        install: 'node install.cjs'
      })
      expect(markerFiles['package/install.cjs']).toContain('process.env.DSH_HUB_DATA_DIR')
      expect(markerFiles['package/install.cjs']).toContain("{ flag: 'wx' }")
      expect(() =>
        execFileSync(process.execPath, ['--check'], {
          input: markerFiles['package/install.cjs'],
          stdio: ['pipe', 'pipe', 'pipe']
        })
      ).not.toThrow()
      await expect(lstat(join(fixture.dataDir, 'native-build-marker.json'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      expect(fixture.env.PATH).toBe(join(fixture.dataDir, 'empty-bin'))
      expect(fixture.env.HOME).toBe(join(fixture.dataDir, 'home'))
      expect(fixture.env.ProgramFiles?.startsWith(fixture.dataDir)).toBe(true)
      expect(fixture.env).not.toHaveProperty('DSH_HUB_E2E_HIDDEN')
      expect(fixture.unexpectedRequests).toEqual([])
    } finally {
      await fixture.close()
    }
    await expect(lstat(fixture.dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects traversal and unsafe archive paths', () => {
    for (const path of [
      '../outside',
      'package/../outside',
      'package/link/../../outside',
      'package/./file',
      '/package/file'
    ]) {
      expect(() => runtimeFixtureTarball([{ path, data: 'unused' }])).toThrow(
        'Unsafe fixture tar path'
      )
    }
  })

  it('cleanup requires the original ownership token', async () => {
    const fixture = await createRuntimePnpmFixture(e2eDataDir('e2e-runtime-pnpm-fixture-owner'))
    const owner = join(fixture.dataDir, 'runtime-pnpm-fixture-owner.json')
    const token = await readFile(owner, 'utf8')
    try {
      await writeFile(owner, 'not-owned')
      await expect(fixture.close()).rejects.toThrow('Refuse unowned fixture cleanup')
      expect((await lstat(fixture.dataDir)).isDirectory()).toBe(true)
    } finally {
      await writeFile(owner, token)
      await fixture.close()
    }
  })

  it('keeps long application data paths isolated without exhausting the Linux socket budget', async () => {
    const ciDataDir =
      '/home/runner/work/dsh-hub-desktop/dsh-hub-desktop/hub-data/e2e-runtime-pnpm-install-6I5ZRl'
    const socketSuffix = 'scoped_dirjgFu2I/SingletonSocket'
    expect(Buffer.byteLength(`${ciDataDir}/temp/${socketSuffix}`)).toBeGreaterThanOrEqual(108)
    const fixture = await createRuntimePnpmFixture(
      e2eDataDir(`e2e-runtime-pnpm-fixture-long-${'x'.repeat(100)}`)
    )
    const tempDir = fixture.env.TMPDIR!
    try {
      expect(dirname(fixture.dataDir)).toBe(E2E_DATA_ROOT)
      const env = e2eEnv(fixture.dataDir, fixture.env)
      expect(env.DSH_HUB_DATA_DIR).toBe(fixture.dataDir)
      expect(env.HOME).toBe(join(fixture.dataDir, 'home'))
      for (const key of ['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'])
        expect(env[key]?.startsWith(fixture.dataDir)).toBe(true)
      expect(env.TMP).toBe(tempDir)
      expect(env.TEMP).toBe(tempDir)
      expect(fixture.env).not.toHaveProperty('DSH_HUB_E2E_HIDDEN')
      if (process.platform === 'linux') {
        expect(dirname(tempDir)).toBe(await realpath('/tmp'))
        expect(Buffer.byteLength(`${tempDir}/${socketSuffix}`)).toBeLessThan(108)
        expect((await lstat(tempDir)).mode & 0o777).toBe(0o700)
      } else {
        expect(tempDir).toBe(join(fixture.dataDir, 'temp'))
      }
    } finally {
      await fixture.close()
    }
    await expect(lstat(tempDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(fixture.dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes only its own directories when registry initialization fails', async () => {
    const baseName = 'e2e-runtime-pnpm-fixture-start-failure'
    const foreign = await createRuntimePnpmFixture(e2eDataDir(`${baseName}-foreign`))
    const before = (await readdir(E2E_DATA_ROOT)).filter((name) => name.startsWith(`${baseName}-`))
    const mkdtemp = vi.mocked(fs.mkdtemp).mockClear()
    const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (
      this: Server
    ) {
      this.emit('error', new Error('Fixture listen failure'))
      return this
    })
    try {
      await expect(createRuntimePnpmFixture(e2eDataDir(baseName))).rejects.toThrow(
        'Fixture listen failure'
      )
      const after = (await readdir(E2E_DATA_ROOT)).filter((name) => name.startsWith(`${baseName}-`))
      expect(after).toEqual(before)
      const created = await Promise.all(mkdtemp.mock.results.map(({ value }) => value))
      expect(created).toHaveLength(process.platform === 'linux' ? 2 : 1)
      for (const path of created)
        await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await lstat(foreign.env.TMPDIR!)).isDirectory()).toBe(true)
      expect((await fetch(`${foreign.registry}@deepseek-ai%2fdsh`)).status).toBe(200)
    } finally {
      listen.mockRestore()
      mkdtemp.mockClear()
      await foreign.close()
    }
  })

  it.each(['owner', 'registry'])(
    'cleans newly created identities when the %s metadata cannot be written',
    async (phase) => {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      const mkdtemp = vi.mocked(fs.mkdtemp).mockClear()
      const write = vi.mocked(fs.writeFile)
      const close = vi.spyOn(Server.prototype, 'close')
      const roots = process.platform === 'linux' ? 2 : 1
      const successfulWrites = phase === 'registry' ? roots : roots - 1
      for (let index = 0; index < successfulWrites; index++)
        write.mockImplementationOnce(actual.writeFile)
      write.mockRejectedValueOnce(new Error('Fixture metadata write failure'))
      try {
        await expect(
          createRuntimePnpmFixture(e2eDataDir(`e2e-runtime-pnpm-fixture-${phase}-write-failure`))
        ).rejects.toThrow('Fixture metadata write failure')
        const created = await Promise.all(mkdtemp.mock.results.map(({ value }) => value))
        expect(created).toHaveLength(roots)
        for (const path of created)
          await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(close).toHaveBeenCalledTimes(phase === 'registry' ? 1 : 0)
      } finally {
        write.mockReset()
        mkdtemp.mockClear()
        close.mockRestore()
      }
    }
  )

  it('refuses a changed scratch nonce without deleting application data or a foreign fixture', async () => {
    const fixture = await createRuntimePnpmFixture(
      e2eDataDir('e2e-runtime-pnpm-fixture-scratch-owner')
    )
    const foreign = await createRuntimePnpmFixture(
      e2eDataDir('e2e-runtime-pnpm-fixture-scratch-foreign')
    )
    const ownedRoot = process.platform === 'linux' ? fixture.env.TMPDIR! : fixture.dataDir
    const ownerPath = join(ownedRoot, 'runtime-pnpm-fixture-owner.json')
    const token = await readFile(ownerPath, 'utf8')
    const parentIdentity = await lstat(dirname(ownedRoot))
    try {
      await writeFile(ownerPath, 'foreign-nonce')
      await expect(fixture.close()).rejects.toThrow('Refuse unowned fixture cleanup')
      expect((await lstat(ownedRoot)).isDirectory()).toBe(true)
      expect((await lstat(fixture.dataDir)).isDirectory()).toBe(true)
      expect((await lstat(foreign.env.TMPDIR!)).isDirectory()).toBe(true)
      expect((await fetch(`${foreign.registry}@deepseek-ai%2fdsh`)).status).toBe(200)
    } finally {
      await writeFile(ownerPath, token)
      await fixture.close()
      await foreign.close()
    }
    const parentAfter = await lstat(dirname(ownedRoot))
    expect(parentAfter.dev).toBe(parentIdentity.dev)
    expect(parentAfter.ino).toBe(parentIdentity.ino)
    await expect(lstat(ownedRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a replacement directory even when its ownership nonce is copied', async () => {
    const fixture = await createRuntimePnpmFixture(
      e2eDataDir('e2e-runtime-pnpm-fixture-root-identity')
    )
    const ownedRoot = process.platform === 'linux' ? fixture.env.TMPDIR! : fixture.dataDir
    const ownerPath = join(ownedRoot, 'runtime-pnpm-fixture-owner.json')
    const token = await readFile(ownerPath, 'utf8')
    const original = `${ownedRoot}-original`
    const originalIdentity = await lstat(ownedRoot)
    await expect(lstat(original)).rejects.toMatchObject({ code: 'ENOENT' })
    await fs.rename(ownedRoot, original)
    await fs.mkdir(ownedRoot, { mode: 0o700 })
    const replacement = await lstat(ownedRoot)
    try {
      await writeFile(ownerPath, token)
      await expect(fixture.close()).rejects.toThrow('Refuse unowned fixture cleanup')
      expect((await lstat(ownedRoot)).ino).toBe(replacement.ino)
      expect((await lstat(original)).isDirectory()).toBe(true)
    } finally {
      await verifyTestDirectory(ownedRoot, replacement)
      await fs.rm(ownedRoot, { recursive: true })
      await verifyTestDirectory(original, originalIdentity)
      await fs.rename(original, ownedRoot)
      await fixture.close()
    }
    await expect(lstat(ownedRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
