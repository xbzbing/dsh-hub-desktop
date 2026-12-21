import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Page } from '@playwright/test'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { E2E_DATA_ROOT } from './data-dir'
import {
  seedInstalledRuntimeFixture,
  seedNativePnpmProfileFixture
} from './installed-runtime-fixture'
import { seedInstance, seedPluginFixture, VERSION } from './plugins-fixture'
import { createRuntimeInstaller } from '../../src/main/local-runtime/runtime-installer'
import { assertNativePnpmProfile } from '../../src/main/local-runtime/pnpm-profile-compatibility'

vi.mock('@playwright/test', async () => {
  const { expect: assert } = await import('vitest')
  return {
    _electron: { launch: vi.fn() },
    expect: (value: unknown) =>
      typeof value === 'boolean'
        ? assert(value)
        : { toBeVisible: async () => assert(value).toEqual({ testId: 'view-home' }) }
  }
})

let dataDir: string
const previousMutationLog = process.env.DSH_E2E_PLUGIN_ADD_LOG

beforeEach(async () => {
  await mkdir(E2E_DATA_ROOT, { recursive: true })
  dataDir = await mkdtemp(join(E2E_DATA_ROOT, 'e2e-installed-runtime-fixture-'))
})

afterEach(async () => {
  if (dirname(dataDir) !== E2E_DATA_ROOT) throw new Error('Refuse non-E2E cleanup')
  await rm(dataDir, { recursive: true, force: true })
  if (previousMutationLog === undefined) delete process.env.DSH_E2E_PLUGIN_ADD_LOG
  else process.env.DSH_E2E_PLUGIN_ADD_LOG = previousMutationLog
})

describe('installed plugin runtime fixture', () => {
  it('seeds pnpm isolated layout where official operations resolve only from the real entry', async () => {
    const fixture = await seedPluginFixture(dataDir)
    const publicEntry = join(fixture.entryDir, 'bin.js')
    const realEntry = realpathSync.native(publicEntry)
    const storeScope = await realpath(
      join(fixture.dataDir, 'runtimes', `dsh-${VERSION}`, 'node_modules', '.pnpm')
    )
    expect(realEntry).not.toBe(publicEntry)
    expect(realEntry.startsWith(storeScope + sep)).toBe(true)
    expect(realEntry).toContain(`@deepseek-ai+dsh@${VERSION}`)
    expect(() =>
      createRequire(publicEntry).resolve('@deepseek-ai/dsh-plugin-manager/operations')
    ).toThrow()
    const operations = createRequire(realEntry).resolve(
      '@deepseek-ai/dsh-plugin-manager/operations'
    )
    expect(
      operations.startsWith(join(storeScope, `@deepseek-ai+dsh-plugin-manager@${VERSION}`) + sep)
    ).toBe(true)
    expect(await readFile(operations, 'utf8')).toContain('export async function runPluginCommand')
  })

  it('is admitted by the real installer without falling back to PATH or downloading', async () => {
    const fixture = await seedPluginFixture(dataDir)
    const installer = createRuntimeInstaller({
      runtimesDir: join(dataDir, 'runtimes'),
      cacheDir: join(dataDir, 'cache'),
      resolvePnpm: async () => {
        throw new Error('Seeded runtime must not resolve pnpm')
      }
    })
    try {
      expect(await installer.isInstalled(VERSION)).toBe(true)
      expect(await installer.listInstalled()).toEqual([
        expect.objectContaining({ version: VERSION, entry: join(fixture.entryDir, 'bin.js') })
      ])
      expect(await installer.ensureInstalled(VERSION)).toEqual(
        expect.objectContaining({ version: VERSION, entry: join(fixture.entryDir, 'bin.js') })
      )
    } finally {
      installer.dispose()
    }
  })

  it('rejects a nonempty profile with no package-manager metadata without changing files', async () => {
    const profile = join(dataDir, 'homes', 'fixture', 'profiles', 'web')
    const packageFile = join(profile, 'node_modules', 'demo-plugin', 'package.json')
    await mkdir(dirname(packageFile), { recursive: true })
    const manifest = JSON.stringify({ name: 'demo-plugin', version: '1.0.0' })
    await writeFile(packageFile, manifest)
    await expect(assertNativePnpmProfile(profile)).rejects.toMatchObject({ code: 'invalid-state' })
    expect(await readFile(packageFile, 'utf8')).toBe(manifest)
  })

  it('admits the seeded hoisted profile without rewriting metadata or installed packages', async () => {
    await seedPluginFixture(dataDir)
    const page = {
      evaluate: async (_callback: unknown, version: string) => {
        expect(version).toBe(VERSION)
        return { ok: true, value: { id: 'fixture' } }
      },
      reload: vi.fn(),
      getByTestId: (testId: string) => ({ testId })
    } as unknown as Page
    expect(await seedInstance(page, dataDir)).toBe('fixture')
    const profile = join(dataDir, 'homes', 'fixture', 'profiles', 'web')
    const packageFile = join(profile, 'node_modules', 'demo-plugin', 'package.json')
    const manifest = await readFile(packageFile, 'utf8')
    expect(JSON.parse(manifest)).toMatchObject({ name: 'demo-plugin', version: '1.0.0' })
    const metadataFile = join(profile, 'node_modules', '.modules.yaml')
    const before = await readFile(metadataFile, 'utf8')
    await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
    expect(await readFile(metadataFile, 'utf8')).toBe(before)
    expect(await readFile(packageFile, 'utf8')).toBe(manifest)
  })

  it('supports a native profile before its first package installation', async () => {
    const profile = join(dataDir, 'homes', 'fixture', 'profiles', 'web')
    await seedNativePnpmProfileFixture(dataDir, profile)
    await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
  })

  it('still rejects a seeded runtime whose installed package version differs', async () => {
    const entryDir = join(
      dataDir,
      'runtimes',
      `dsh-${VERSION}`,
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'lib'
    )
    await seedInstalledRuntimeFixture(entryDir, '0.0.1', 'process.exit(0)')
    const installer = createRuntimeInstaller({
      runtimesDir: join(dataDir, 'runtimes'),
      cacheDir: join(dataDir, 'cache')
    })
    try {
      expect(await installer.isInstalled(VERSION)).toBe(false)
      expect(await installer.listInstalled()).toEqual([])
    } finally {
      installer.dispose()
    }
  })
})
