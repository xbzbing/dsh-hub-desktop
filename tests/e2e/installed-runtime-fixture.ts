import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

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
