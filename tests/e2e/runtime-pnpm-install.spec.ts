import { _electron as electron, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { e2eDataDir, e2eEnv } from './data-dir'
import { buildLaunchArgs } from './launch-args'
import { seedInstalledRuntimeFixture } from './installed-runtime-fixture'
import { E2E_TIMEOUT } from './timeouts'
import {
  BUILD_FIXTURE_ID,
  RUNTIME_FIXTURE_VERSION,
  createRuntimePnpmFixture,
  type RuntimePnpmFixture
} from './runtime-pnpm-fixture'

const DATA_DIR = e2eDataDir('e2e-runtime-pnpm-install')
const OLD_VERSION = '98.0.0-e2e.1'
const exec = promisify(execFile)
let fixture: RuntimePnpmFixture | undefined
let app: ElectronApplication | undefined
let win: Page

async function installedVersions(): Promise<string[]> {
  return win.evaluate(async () => {
    const result = await window.dshHub.runtime.listDshVersions()
    if (!result.ok) throw new Error(result.message)
    return result.value.installed
  })
}

async function runtimeStatus(): Promise<string | null> {
  return win.evaluate(async () => {
    const result = await window.dshHub.instances.list()
    if (!result.ok) throw new Error(result.message)
    return result.value[0]?.runtimeStatus ?? null
  })
}

async function entryEvidence(
  path: string
): Promise<Array<{ entry: string; nodeVersion: string; runAsNode: string }>> {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  return text.trim() === ''
    ? []
    : text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
}

/** 失败时把安装证据落盘：只读私有测试目录，供 CI 产物直接定位拒绝原因。 */
async function readEvidence(path: string, maxBytes = 512 * 1024): Promise<string> {
  const text = await readFile(path, 'utf8').catch(
    (error: NodeJS.ErrnoException) => `unreadable: ${error.code ?? error.message}`
  )
  return text.length > maxBytes
    ? `${text.slice(0, maxBytes)}\n…truncated at ${maxBytes} bytes`
    : text
}

test.beforeAll(async () => {
  fixture = await createRuntimePnpmFixture(DATA_DIR)
  app = await electron.launch({
    args: buildLaunchArgs(),
    env: e2eEnv(fixture.dataDir, fixture.env)
  })
  win = await app.firstWindow()
})

test.afterEach(async () => {
  const testInfo = test.info()
  if (!fixture || testInfo.status === testInfo.expectedStatus) return
  const isolated = fixture
  const runtimeDir = join(isolated.dataDir, 'runtimes', `dsh-${RUNTIME_FIXTURE_VERSION}`)
  const modules = join(runtimeDir, 'node_modules')
  const evidenceDir = testInfo.outputPath('installer-evidence')
  await mkdir(evidenceDir, { recursive: true })
  const files: Record<string, string> = {
    'installing.json': await readEvidence(join(runtimeDir, 'installing.json')),
    'pnpm-workspace.yaml': await readEvidence(join(runtimeDir, 'pnpm-workspace.yaml')),
    'package.json': await readEvidence(join(runtimeDir, 'package.json')),
    // 附件默认忽略隐藏文件，用普通文件名保留 pnpm 的安装元数据。
    'modules-yaml.txt': await readEvidence(join(modules, '.modules.yaml')),
    'pnpm-lock.yaml': await readEvidence(join(runtimeDir, 'pnpm-lock.yaml')),
    'virtual-store.txt': (
      await readdir(join(modules, '.pnpm')).catch((error: NodeJS.ErrnoException) => [
        `unreadable: ${error.code ?? error.message}`
      ])
    ).join('\n'),
    'main.log': await readEvidence(join(isolated.dataDir, 'logs', 'main.log')),
    'runtime-log.txt': await win
      .getByTestId('detail-logbar-body')
      .innerText()
      .catch((error: Error) => `unavailable: ${error.message}`)
  }
  for (const [name, body] of Object.entries(files))
    await writeFile(join(evidenceDir, name), body, 'utf8')
  const summary = join(evidenceDir, 'summary.json')
  await writeFile(
    summary,
    JSON.stringify(
      {
        requests: isolated.requests,
        unexpectedRequests: isolated.unexpectedRequests,
        runtimeDir,
        evidence: Object.keys(files)
      },
      null,
      2
    ),
    'utf8'
  )
  await testInfo.attach('isolated-runtime-install-evidence', {
    path: summary,
    contentType: 'application/json'
  })
})

test.afterAll(async () => {
  try {
    await app?.close()
  } finally {
    await fixture?.close()
  }
})

test('native pnpm 升级到新发布运行时：迁移旧安装、拒绝后重试并复用入口', async () => {
  if (!fixture || !app) throw new Error('Missing isolated fixture')
  const isolated = fixture
  const host = await app.evaluate(({ app }) => ({
    nodeVersion: process.version,
    electronVersion: process.versions.electron,
    packaged: app.isPackaged,
    path: process.env.PATH,
    home: process.env.HOME,
    nodeCarrierExecutable:
      process.platform === 'darwin'
        ? (process as { helperExecPath?: string }).helperExecPath || process.execPath
        : process.execPath
  }))
  expect(host.packaged).toBe(false)
  expect(host.path).toBe(join(isolated.dataDir, 'empty-bin'))
  expect(host.home).toBe(join(isolated.dataDir, 'home'))
  await expect(win.getByTestId('app-shell')).toBeVisible()
  const runtimes = join(isolated.dataDir, 'runtimes')
  await seedInstalledRuntimeFixture(
    join(runtimes, `dsh-${OLD_VERSION}`, 'node_modules', '@deepseek-ai', 'dsh', 'lib'),
    OLD_VERSION,
    ''
  )
  const runtimeDir = join(runtimes, `dsh-${RUNTIME_FIXTURE_VERSION}`)
  await mkdir(runtimeDir)
  const workspacePath = join(runtimeDir, 'pnpm-workspace.yaml')
  const incomplete = join(runtimeDir, 'installing.json')
  await writeFile(
    workspacePath,
    `${JSON.stringify({ packages: ['.'], allowBuilds: {} }, null, 2)}\n`
  )
  await writeFile(incomplete, JSON.stringify({ version: RUNTIME_FIXTURE_VERSION }))
  const created = await win.evaluate(
    (version) =>
      window.dshHub.instances.create({
        transport: 'local',
        name: 'Native PNPM 升级',
        authMode: 'none',
        dshVersion: version,
        useDefaultSpace: false
      }),
    OLD_VERSION
  )
  if (!created.ok) throw new Error(created.message)
  const instanceId = created.value.id
  const instanceVersion = () =>
    win.evaluate(async (id) => {
      const result = await window.dshHub.instances.get(id)
      if (!result.ok) throw new Error(result.message)
      return result.value?.transport === 'local' ? result.value.dshVersion : undefined
    }, instanceId)
  await win.reload()
  await win.getByTestId(`detail-${instanceId}`).click()
  expect(await installedVersions()).toEqual([OLD_VERSION])
  expect(await instanceVersion()).toBe(OLD_VERSION)

  const dialog = win.getByTestId('runtime-confirm-dialog')
  await win.getByTestId('check-version-btn').click()
  await expect(win.getByTestId('version-check-result')).toContainText(RUNTIME_FIXTURE_VERSION)
  await win.getByTestId('upgrade-btn').click()

  const builds = win.getByTestId('runtime-confirm-builds')
  const packages = win.getByTestId('runtime-confirm-builds-list').getByRole('listitem')
  await expect(builds).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(packages).toHaveText([BUILD_FIXTURE_ID])
  const buildMarker = join(isolated.dataDir, 'native-build-marker.json')
  const entryMarker = join(isolated.dataDir, 'runtime-entry-marker.jsonl')
  expect((await lstat(incomplete)).isFile()).toBe(true)
  await expect(lstat(buildMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await installedVersions()).toEqual([OLD_VERSION])
  expect(
    [
      ...new Set(
        isolated.requests
          .filter((item) => item.method === 'GET' && item.path.startsWith('/tarballs/'))
          .map((item) => item.path)
      )
    ].sort()
  ).toEqual(['/tarballs/dsh.tgz', '/tarballs/native-marker.tgz', '/tarballs/ranged-1.0.0.tgz'])

  // A denied build remains incomplete, never executes the lifecycle, and cannot be reused.
  await win.getByTestId('runtime-confirm-cancel').click()
  await expect(dialog).toBeHidden()
  await expect(win.getByTestId('upgrade-error')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  expect((await lstat(incomplete)).isFile()).toBe(true)
  await expect(lstat(buildMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await entryEvidence(entryMarker)).toEqual([])
  expect(await installedVersions()).toEqual([OLD_VERSION])
  expect(await instanceVersion()).toBe(OLD_VERSION)
  const deniedPolicy = JSON.parse(await readFile(workspacePath, 'utf8'))
  const [releaseAgePath] = Object.keys(deniedPolicy.include)
  expect(releaseAgePath).toMatch(/^\.\/pnpm-release-age-[a-f0-9]{64}\.yaml$/)
  const include = { [releaseAgePath!]: ['minimumReleaseAgeExclude'] }
  expect(deniedPolicy).toEqual({ packages: ['.'], allowBuilds: {}, include })
  const releaseAge = await readFile(join(runtimeDir, releaseAgePath!), 'utf8')
  expect(releaseAge).toContain('minimumReleaseAgeExclude:')
  expect(releaseAge).toContain(`@deepseek-ai/dsh@${RUNTIME_FIXTURE_VERSION}`)
  expect(releaseAge).toContain(BUILD_FIXTURE_ID)
  expect(releaseAge).not.toContain('dsh-hub-e2e-release-age-range')

  await win.getByTestId('upgrade-retry-btn').click()
  await expect(builds).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(packages).toHaveText([BUILD_FIXTURE_ID])
  await expect(lstat(buildMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  await win.getByTestId('runtime-confirm-accept').click()
  await expect(dialog).toBeHidden()

  // Installation evidence is independent of the stub entry's quiet exit (not a DSH server).
  await expect(win.getByTestId('upgrade-done')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  expect(await instanceVersion()).toBe(RUNTIME_FIXTURE_VERSION)
  expect(await installedVersions()).toEqual([RUNTIME_FIXTURE_VERSION, OLD_VERSION])
  await expect(lstat(incomplete)).rejects.toMatchObject({ code: 'ENOENT' })
  const evidenceText = await readFile(buildMarker, 'utf8')
  const evidence = JSON.parse(evidenceText)
  expect(evidence).toMatchObject({
    package: BUILD_FIXTURE_ID,
    nodeVersion: host.nodeVersion,
    electronVersion: host.electronVersion,
    execPath: host.nodeCarrierExecutable,
    runAsNode: '1',
    lifecycleEvent: 'install'
  })
  const policy = JSON.parse(await readFile(workspacePath, 'utf8'))
  expect(policy).toEqual({ packages: ['.'], allowBuilds: { [BUILD_FIXTURE_ID]: true }, include })
  expect(await readFile(join(runtimeDir, releaseAgePath!), 'utf8')).toBe(releaseAge)
  const modules = JSON.parse(
    await readFile(join(runtimeDir, 'node_modules', '.modules.yaml'), 'utf8')
  )
  expect(modules.packageManager).toBe('pnpm@12.30.1')
  const manifest = JSON.parse(await readFile(join(runtimeDir, 'package.json'), 'utf8'))
  expect(manifest.dependencies['@deepseek-ai/dsh']).toBe(RUNTIME_FIXTURE_VERSION)
  const expectedEntry = await realpath(
    join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  )
  const inside = relative(await realpath(runtimeDir), expectedEntry)
  expect(inside).not.toBe('')
  expect(inside).not.toBe('..')
  expect(inside.startsWith(`..${sep}`)).toBe(false)
  expect(isAbsolute(inside)).toBe(false)
  await expect(win.getByTestId('open-view-btn')).toBeEnabled()
  await win.getByTestId('open-view-btn').click()
  await expect
    .poll(async () => (await entryEvidence(entryMarker)).length, { timeout: E2E_TIMEOUT.operation })
    .toBe(1)
  const firstEntry = (await entryEvidence(entryMarker))[0]
  expect(firstEntry).toMatchObject({ entry: expectedEntry })
  await expect.poll(runtimeStatus, { timeout: E2E_TIMEOUT.operation }).not.toBe('starting')
  expect(await runtimeStatus()).not.toBe('running')

  // A second UI start resolves the installed private entry without download/rebuild approval.
  const tarballCount = isolated.requests.filter((item) => item.path.startsWith('/tarballs/')).length
  await expect(win.getByTestId('open-view-btn')).toBeEnabled()
  await win.getByTestId('open-view-btn').click()
  await expect
    .poll(async () => (await entryEvidence(entryMarker)).length, { timeout: E2E_TIMEOUT.operation })
    .toBe(2)
  expect((await entryEvidence(entryMarker))[1]).toMatchObject({ entry: expectedEntry })
  await expect(dialog).toBeHidden()
  expect(await readFile(buildMarker, 'utf8')).toBe(evidenceText)
  expect(isolated.requests.filter((item) => item.path.startsWith('/tarballs/'))).toHaveLength(
    tarballCount
  )
  expect(isolated.unexpectedRequests).toEqual([])
  expect(await installedVersions()).toEqual([RUNTIME_FIXTURE_VERSION, OLD_VERSION])
})

test('native pnpm 复用旧 profile store、锁文件与未批准的构建证据', async () => {
  if (!fixture) throw new Error('Missing isolated fixture')
  // 开发命令固定 12.26.0；复用启动本用例的 pnpm，避免另一个测试专用下载源。
  const previous = process.env.npm_execpath
  if (!previous || !isAbsolute(previous)) throw new Error('Missing pinned development pnpm')
  const current = join(
    process.cwd(),
    'build',
    'pnpm-runtime',
    'pnpm',
    process.platform === 'win32' ? 'pnpm.exe' : 'pnpm'
  )
  const profile = join(fixture.dataDir, 'compat-profile')
  await mkdir(profile)
  const env = e2eEnv(fixture.dataDir, fixture.env)
  const opts = { cwd: profile, env, timeout: E2E_TIMEOUT.operation }
  const run = (binary: string, args: string[]) =>
    exec(binary, ['--pm-on-fail=ignore', ...args], opts)
  const old = (args: string[]) => run(previous, args)
  expect((await old(['--version'])).stdout.trim()).toBe('12.26.0')
  expect((await run(current, ['--version'])).stdout.trim()).toBe('12.30.1')
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({ private: true, packageManager: 'pnpm@12.26.0' })
  )
  await writeFile(join(profile, 'pnpm-workspace.yaml'), 'packages: ["."]\nnodeLinker: hoisted\n')
  const store = join(fixture.dataDir, 'compat-store')
  const args = [
    '--registry',
    fixture.registry,
    `--config.store-dir=${store}`,
    `--config.cache-dir=${join(fixture.dataDir, 'compat-cache')}`,
    `--config.state-dir=${join(fixture.dataDir, 'compat-state')}`
  ]
  const pkg = 'dsh-hub-e2e-release-age-range'
  const manifestPath = join(profile, 'node_modules', pkg, 'package.json')
  const metadataPath = join(profile, 'node_modules', '.modules.yaml')
  await old(['add', '--save-exact', `${pkg}@1.0.0`, ...args])
  const metadataBefore = JSON.parse(await readFile(metadataPath, 'utf8'))
  expect(metadataBefore).toMatchObject({
    packageManager: 'pnpm@12.26.0',
    layoutVersion: 5,
    nodeLinker: 'hoisted'
  })
  const storeRoot = await realpath(join(store, 'v11'))
  expect(await realpath(metadataBefore.storeDir)).toBe(storeRoot)
  const sentinels = [join(storeRoot, 'sentinel.txt'), join(profile, 'node_modules', '.sentinel')]
  await Promise.all(sentinels.map((path) => writeFile(path, 'keep', { flag: 'wx' })))
  const assertSentinels = async () => {
    for (const path of sentinels) expect(await readFile(path, 'utf8')).toBe('keep')
  }
  const lockPath = join(profile, 'pnpm-lock.yaml')
  const initialLock = await readFile(lockPath, 'utf8')
  await run(current, ['install', '--frozen-lockfile', '--offline', ...args])
  expect(await readFile(lockPath, 'utf8')).toBe(initialLock)
  await assertSentinels()
  await run(current, ['add', '--save-exact', `${pkg}@1.1.0`, ...args])
  expect(JSON.parse(await readFile(manifestPath, 'utf8')).version).toBe('1.1.0')
  const metadataAfter = JSON.parse(await readFile(metadataPath, 'utf8'))
  expect(metadataAfter).toMatchObject({
    packageManager: 'pnpm@12.30.1',
    layoutVersion: 5,
    nodeLinker: 'hoisted'
  })
  expect(await realpath(metadataAfter.storeDir)).toBe(storeRoot)
  await assertSentinels()

  const pending = join(fixture.dataDir, 'compat-pending')
  await mkdir(pending)
  await writeFile(join(pending, 'package.json'), '{"private":true}\n')
  await writeFile(join(pending, 'age.yaml'), '')
  await writeFile(
    join(pending, 'pnpm-workspace.yaml'),
    'packages: ["."]\nallowBuilds: {}\ninclude:\n  ./age.yaml: [minimumReleaseAgeExclude]\n'
  )
  const pendingArgs = [
    'add',
    '--save-exact',
    `@deepseek-ai/dsh@${RUNTIME_FIXTURE_VERSION}`,
    '--reporter=ndjson',
    '--config.loglevel=info',
    '--config.strict-dep-builds=true',
    '--config.allow-builds={}',
    ...args
  ]
  const denied = async (result: ReturnType<typeof exec>) => {
    const output = await result.catch(
      (error: { code: number; stdout: string; stderr: string }) => error
    )
    expect(output).toMatchObject({ code: 1 })
    const events = `${output.stdout}\n${output.stderr}`.split(/\r?\n/).flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
    expect(
      events.filter((event) => event.level === 'error'),
      String(output.stderr)
    ).toEqual([expect.objectContaining({ code: 'ERR_PNPM_IGNORED_BUILDS' })])
  }
  await denied(old(['--dir', pending, ...pendingArgs]))
  const pendingLock = join(pending, 'pnpm-lock.yaml')
  const pendingModules = join(pending, 'node_modules', '.modules.yaml')
  const [oldLock, oldModules] = await Promise.all([readFile(pendingLock), readFile(pendingModules)])
  expect(JSON.parse(oldModules.toString())).toMatchObject({
    packageManager: 'pnpm@12.26.0',
    ignoredBuilds: [BUILD_FIXTURE_ID]
  })
  await denied(run(current, ['--dir', pending, ...pendingArgs]))
  expect(await readFile(pendingLock)).toEqual(oldLock)
  expect(await readFile(pendingModules)).toEqual(oldModules)
  expect(fixture.unexpectedRequests).toEqual([])
})
