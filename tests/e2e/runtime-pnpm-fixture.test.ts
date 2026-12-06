import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { e2eDataDir } from './data-dir'
import { resolveE2ERuntimeRegistry } from '../../src/main/local-runtime/runtime-e2e-registry'
import {
  BUILD_FIXTURE_ID,
  BUILD_FIXTURE_NAME,
  BUILD_FIXTURE_VERSION,
  RUNTIME_FIXTURE_VERSION,
  createRuntimePnpmFixture,
  runtimeFixtureTarball
} from './runtime-pnpm-fixture'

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
})
