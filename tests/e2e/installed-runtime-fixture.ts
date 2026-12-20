import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 隔离布局运行时的公开入口与私有 store 位置。 */
export interface IsolatedRuntimeFixture {
  /** 公开的 dsh 入口目录；经目录链接指向 store 内的真实包。 */
  entryDir: string
  /** store 内 dsh 的真实包目录；pnpm 把直接依赖链接在它的同级作用域下。 */
  packageDir: string
  /** 运行时私有的 `.pnpm` store 根。 */
  storeDir: string
}

/** 目录链接类型：Windows 用 junction，其余平台用目录符号链接。 */
export const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

/** Seed a private DSH package with the same identity used by runtime admission. */
export async function seedInstalledRuntimeFixture(
  entryDir: string,
  version: string,
  source: string
): Promise<void> {
  await mkdir(entryDir, { recursive: true })
  await writeFile(
    join(dirname(entryDir), 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' } })
  )
  await writeFile(join(entryDir, 'bin.js'), source, 'utf8')
}

/**
 * 按 pnpm 隔离布局播种运行时：公开作用域只放指向 `.pnpm` store 的 dsh 目录链接，
 * 真实包位于 store 内，同级依赖也只有从真实入口解析时才能看到。
 */
export async function seedIsolatedRuntimeFixture(
  runtimeDir: string,
  version: string,
  source: string
): Promise<IsolatedRuntimeFixture> {
  const storeDir = join(runtimeDir, 'node_modules', '.pnpm')
  const packageDir = join(
    storeDir,
    `@deepseek-ai+dsh@${version}`,
    'node_modules',
    '@deepseek-ai',
    'dsh'
  )
  await seedInstalledRuntimeFixture(join(packageDir, 'lib'), version, source)
  const scopeDir = join(runtimeDir, 'node_modules', '@deepseek-ai')
  await mkdir(scopeDir, { recursive: true })
  await symlink(packageDir, join(scopeDir, 'dsh'), directoryLinkType)
  return { entryDir: join(scopeDir, 'dsh', 'lib'), packageDir, storeDir }
}

/** Regular package directories in these fixtures model a native pnpm hoisted profile. */
export async function seedNativePnpmProfileFixture(
  dataDir: string,
  profileDir: string
): Promise<void> {
  const modulesDir = join(profileDir, 'node_modules')
  const storeDir = join(dataDir, 'pnpm-cache', 'store', 'v11')
  await mkdir(storeDir, { recursive: true })
  await mkdir(modulesDir, { recursive: true })
  await writeFile(
    join(modulesDir, '.modules.yaml'),
    `${JSON.stringify({ packageManager: 'pnpm@12.26.0', layoutVersion: 5, nodeLinker: 'hoisted', storeDir }, null, 2)}\n`
  )
}
