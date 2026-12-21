import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertNativePnpmProfile, resolveHostModulesDir } from './pnpm-profile-compatibility'
import { configurePluginMessages } from './plugin-messages'

let root: string
let owner: string
let profile: string

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'e2e-profile-layout-'))
  owner = randomUUID()
  await writeFile(join(root, '.test-owner'), owner)
  profile = join(root, 'profile')
  await mkdir(profile)
})

afterEach(async () => {
  // 仅清理由本用例创建且 ownership 与解析后的私有根均匹配的临时目录。
  expect(basename(root)).toMatch(/^e2e-profile-layout-/)
  expect(await realpath(dirname(root))).toBe(await realpath(tmpdir()))
  expect(await realpath(root)).toBe(resolve(root))
  expect(await readFile(join(root, '.test-owner'), 'utf8')).toBe(owner)
  await rm(root, { recursive: true, force: true })
})

function metadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    packageManager: 'pnpm@12.26.0',
    layoutVersion: 5,
    storeDir: '/private/isolated/store/v11',
    nodeLinker: 'hoisted',
    ...overrides
  }
}

async function modulesFile(text: string): Promise<string> {
  const modules = join(profile, 'node_modules')
  await mkdir(modules, { recursive: true })
  const path = join(modules, '.modules.yaml')
  await writeFile(path, text)
  return path
}

async function expectDenied(): Promise<void> {
  await expect(assertNativePnpmProfile(profile)).rejects.toMatchObject({
    code: 'invalid-state',
    message: expect.stringContaining('请用原安装器备份并手动迁移')
  })
}

async function removeFixtureEntry(path: string): Promise<void> {
  expect(await readFile(join(root, '.test-owner'), 'utf8')).toBe(owner)
  expect((await realpath(dirname(path))).startsWith(root + sep)).toBe(true)
  expect(resolve(path).startsWith(root + sep)).toBe(true)
  await rm(path)
}

describe('assertNativePnpmProfile', () => {
  it.each(['zh', 'en'] as const)(
    'reports the actual rejection in %s without exposing installation metadata',
    async (language) => {
      const secrets = [
        'unverified-private-manager',
        '/private/user-data/secret-store',
        'private-linker-value',
        'private-metadata-token'
      ]
      const text = JSON.stringify(
        metadata({
          packageManager: secrets[0],
          storeDir: secrets[1],
          nodeLinker: secrets[2],
          token: secrets[3]
        })
      )
      const path = await modulesFile(text)
      configurePluginMessages(() => language)
      try {
        const error: unknown = await assertNativePnpmProfile(profile).catch(
          (value: unknown) => value
        )
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({
          code: 'invalid-state',
          message:
            language === 'zh'
              ? '无法安全使用 Hub 自带 pnpm 修改此 profile：现有 packageManager 不在已确认兼容的 pnpm 12 版本中。请用原安装器备份并手动迁移；Hub 不会自动清理、purge、force 或 rebuild 原有 profile store。'
              : 'Hub cannot safely modify this profile with its bundled pnpm: The existing packageManager is not a verified compatible pnpm 12 version. Back up and migrate it manually with its original installer; Hub will not automatically clean, purge, force or rebuild the existing profile store.'
        })
        if (!(error instanceof Error)) throw new Error('Missing profile rejection')
        for (const secret of secrets) expect(error.message).not.toContain(secret)
        expect(error.message).not.toContain(path)
        expect(error.message).not.toMatch(/main\.runtime\.|\{reason\}/)
        expect(await readFile(path, 'utf8')).toBe(text)
      } finally {
        configurePluginMessages(() => 'zh')
      }
    }
  )

  it('允许缺 node_modules 的首装，不创建目录或修改 profile manifest', async () => {
    const manifest = JSON.stringify({ dependencies: { 'user-package': '1.0.0' } })
    await writeFile(join(profile, 'package.json'), manifest)
    await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
    expect(await readdir(profile)).toEqual(['package.json'])
    expect(await readFile(join(profile, 'package.json'), 'utf8')).toBe(manifest)
  })

  it('允许空 node_modules，且保持目录为空', async () => {
    await mkdir(join(profile, 'node_modules'))
    await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
    expect(await readdir(join(profile, 'node_modules'))).toEqual([])
  })

  it.each(['hoisted', 'isolated'])(
    '允许 native12.26 JSON %s 布局，保留原数据',
    async (nodeLinker) => {
      const text = JSON.stringify({
        hoistedDependencies: { 'example@1.0.0': { example: 'private' } },
        included: { dependencies: true },
        ...metadata({ nodeLinker })
      })
      const path = await modulesFile(text)
      await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
      expect(await readFile(path, 'utf8')).toBe(text)
    }
  )

  it('允许受限根 scalar YAML 和 Windows v11 store 字符串，不访问 storeDir', async () => {
    await modulesFile(
      [
        '# metadata',
        "packageManager: 'pnpm@12.26.0'",
        'layoutVersion: 5',
        "storeDir: 'C:\\private\\store\\v11'",
        'nodeLinker: hoisted'
      ].join('\n')
    )
    await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
  })

  it.each([
    { packageManager: 'pnpm@10.34.9', storeDir: '/private/store/v10' },
    { packageManager: 'pnpm@11.0.0' },
    { packageManager: 'pnpm@12.0.0' },
    { packageManager: 'pnpm@12.27.0' },
    { packageManager: 'pnpm@13.0.0' },
    { packageManager: 'pnpm@12.26.0-beta.1' },
    { packageManager: 'npm@12.26.0' },
    { packageManager: undefined },
    { layoutVersion: 6 },
    { layoutVersion: '5' },
    { layoutVersion: undefined },
    { storeDir: '/private/store/v10' },
    { storeDir: '/private/store/v12' },
    { storeDir: '/private/store/v11/../../other' },
    { storeDir: 'v11' },
    { storeDir: null },
    { nodeLinker: 'pnp' },
    { nodeLinker: undefined }
  ])('拒绝未确认的 manager/layout/store/linker：%j', async (overrides) => {
    const text = JSON.stringify(metadata(overrides))
    const path = await modulesFile(text)
    await expectDenied()
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it.each(['pnpm@12.5.1', 'pnpm@12.26.0', 'pnpm@12.29.0', 'pnpm@12.30.1'])(
    '允许已确认兼容并有相同 layout5/storev11 证据的版本 %s',
    async (packageManager) => {
      await modulesFile(JSON.stringify(metadata({ packageManager })))
      await expect(assertNativePnpmProfile(profile)).resolves.toBeUndefined()
    }
  )

  it.each([
    '{"packageManager":"pnpm@10.0.0","packageManager":"pnpm@12.26.0","layoutVersion":5,"storeDir":"/store/v11","nodeLinker":"hoisted"}',
    '{"packageManager":"pnpm@10.0.0","package\\u004danager":"pnpm@12.26.0","layoutVersion":5,"storeDir":"/store/v11","nodeLinker":"hoisted"}',
    JSON.stringify({ ...metadata(), nested: { storeDir: '/store/v10' } }),
    JSON.stringify({ ...metadata(), nested: [{ packageManager: 'pnpm@10.0.0' }] }),
    JSON.stringify({ ...metadata(), nested: { layoutVersion: 5 } }),
    JSON.stringify({ ...metadata(), nested: { nodeLinker: 'hoisted' } }),
    JSON.stringify({ ...metadata(), nested: JSON.parse('['.repeat(40) + '0' + ']'.repeat(40)) }),
    JSON.stringify([]),
    '{broken',
    '',
    'packageManager: pnpm@12.26.0\npackageManager: pnpm@12.26.0',
    'packageManager: pnpm@12.26.0\nnested:\n  layoutVersion: 5',
    'packageManager: &manager pnpm@12.26.0',
    'packageManager: *manager',
    'packageManager: !!str pnpm@12.26.0',
    'packageManager: |\n  pnpm@12.26.0',
    'packageManager: { value: pnpm@12.26.0 }',
    '<<: *metadata'
  ])('拒绝重复、嵌套伪造及不支持的结构：%s', async (text) => {
    await modulesFile(text)
    await expectDenied()
  })

  it('拒绝 symlink metadata，原目标内容和链接均不变', async () => {
    const externalDir = join(root, 'external-metadata')
    await mkdir(externalDir)
    const external = join(externalDir, 'other-marker')
    const text = JSON.stringify(metadata())
    await writeFile(external, text)
    await mkdir(join(profile, 'node_modules'))
    const path = join(profile, 'node_modules', '.modules.yaml')
    await symlink(
      process.platform === 'win32' ? externalDir : external,
      path,
      process.platform === 'win32' ? 'junction' : 'file'
    )
    await expectDenied()
    expect((await lstat(path)).isSymbolicLink()).toBe(true)
    expect(await readFile(external, 'utf8')).toBe(text)
  })

  it('拒绝 metadata 目录、超大文件和无效 UTF-8', async () => {
    const path = await modulesFile('x'.repeat(1024 * 1024 + 1))
    await expectDenied()
    await writeFile(path, Buffer.from([0xff, 0xfe]))
    await expectDenied()
    await removeFixtureEntry(path)
    await mkdir(path)
    await expectDenied()
  })

  it.each(['.pnpm', '.bin', 'unknown-package', 'unknown.txt'])(
    '拒绝无 metadata 的真实用户内容 %s',
    async (name) => {
      await mkdir(join(profile, 'node_modules'))
      const path = join(profile, 'node_modules', name)
      await writeFile(path, 'must remain')
      await expectDenied()
      expect(await readFile(path, 'utf8')).toBe('must remain')
    }
  )

  it('拒绝 node_modules 本身的 symlink，不访问目标布局', async () => {
    const outside = join(root, 'outside')
    await mkdir(outside)
    await symlink(
      outside,
      join(profile, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expectDenied()
    expect(await readdir(outside)).toEqual([])
  })

  it('允许精确指向可信 Host 同名包的首装 symlinks', async () => {
    const hostModulesDir = join(root, 'host', 'node_modules')
    const name = '@deepseek-ai/dsh-app-boot'
    await mkdir(join(hostModulesDir, name), { recursive: true })
    await mkdir(join(profile, 'node_modules', '@deepseek-ai'), { recursive: true })
    await symlink(
      join(hostModulesDir, name),
      join(profile, 'node_modules', name),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(assertNativePnpmProfile(profile, { hostModulesDir })).resolves.toBeUndefined()
    await expectDenied()
  })

  it('可信 Host 不放行任意外链、普通包实体或隐藏内容', async () => {
    const hostModulesDir = join(root, 'host', 'node_modules')
    const modules = join(profile, 'node_modules')
    const other = join(root, 'other-package')
    await mkdir(join(hostModulesDir, 'example'), { recursive: true })
    await mkdir(other)
    await mkdir(modules)
    await symlink(
      other,
      join(modules, 'example'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(assertNativePnpmProfile(profile, { hostModulesDir })).rejects.toMatchObject({
      code: 'invalid-state'
    })
    await removeFixtureEntry(join(modules, 'example'))
    await mkdir(join(modules, 'example'))
    await expect(assertNativePnpmProfile(profile, { hostModulesDir })).rejects.toMatchObject({
      code: 'invalid-state'
    })
    await writeFile(join(modules, '.pnpm'), 'user data')
    await expect(assertNativePnpmProfile(profile, { hostModulesDir })).rejects.toMatchObject({
      code: 'invalid-state'
    })
    expect(await readFile(join(modules, '.pnpm'), 'utf8')).toBe('user data')
  })

  it('即使有可信 Host 也不把无 metadata 的空 scope 目录当成已确认首装', async () => {
    const hostModulesDir = join(root, 'host', 'node_modules')
    await mkdir(hostModulesDir, { recursive: true })
    await mkdir(join(profile, 'node_modules', '@unknown'), { recursive: true })
    await expect(assertNativePnpmProfile(profile, { hostModulesDir })).rejects.toMatchObject({
      code: 'invalid-state'
    })
  })

  it('Host 的 node_modules 从入口原生 realpath 推导并规范化大小写', async ({ skip }) => {
    const packageDir = join(root, 'Runtime', 'node_modules', '@deepseek-ai', 'dsh')
    const hostModulesDir = join(packageDir, 'node_modules')
    await mkdir(join(hostModulesDir, '@deepseek-ai', 'dsh-web-app'), { recursive: true })
    await mkdir(join(packageDir, 'lib'), { recursive: true })
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
    await writeFile(join(packageDir, 'lib', 'bin.js'), '')
    const wrongEntry = join(root, 'runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    const wrongHostModulesDir = join(
      root,
      'runtime',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'node_modules'
    )
    if (!existsSync(wrongEntry)) skip('需要大小写不敏感的文件系统')
    if (realpathSync(wrongEntry) === realpathSync.native(wrongEntry))
      skip('当前平台的 JS realpath 不保留入口大小写差异')
    expect(resolveHostModulesDir(wrongEntry)).toBe(realpathSync.native(hostModulesDir))
    expect(resolveHostModulesDir(join(packageDir, 'lib', 'bin.js'))).toBe(
      realpathSync.native(hostModulesDir)
    )
    expect(resolveHostModulesDir(wrongEntry)).not.toBe(realpathSync(wrongHostModulesDir))
    await mkdir(join(profile, 'node_modules', '@deepseek-ai'), { recursive: true })
    await symlink(
      join(hostModulesDir, '@deepseek-ai', 'dsh-web-app'),
      join(profile, 'node_modules', '@deepseek-ai', 'dsh-web-app'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(
      assertNativePnpmProfile(profile, { hostModulesDir: resolveHostModulesDir(wrongEntry) })
    ).resolves.toBeUndefined()
  })
})
