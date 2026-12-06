import { _electron as electron, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { e2eDataDir, e2eEnv } from './data-dir'
import { buildLaunchArgs } from './launch-args'
import { E2E_TIMEOUT } from './timeouts'
import {
  BUILD_FIXTURE_ID,
  RUNTIME_FIXTURE_VERSION,
  createRuntimePnpmFixture,
  type RuntimePnpmFixture
} from './runtime-pnpm-fixture'

const DATA_DIR = e2eDataDir('e2e-runtime-pnpm-install')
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

test('native pnpm 私有安装：拒绝脚本不完成，精确批准后 rebuild 并复用入口', async () => {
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
  expect(await installedVersions()).toEqual([])

  // Real pointer and keyboard inputs drive the production wizard and confirmation dialogs.
  await win.getByTestId('empty-new-btn').click()
  await win.getByRole('button', { name: '下一步', exact: true }).click()
  await win.getByTestId('wizard-name').click()
  await win.keyboard.press('ControlOrMeta+A')
  await win.keyboard.type('Native PNPM 隔离安装')
  await win.getByRole('button', { name: '下一步', exact: true }).click()
  await expect(win.getByTestId('wizard-step-3')).toBeVisible()
  await win.getByTestId('wizard-create').click()
  await expect(win.getByTestId('wizard')).toBeHidden()
  const instance = await win.evaluate(async () => {
    const result = await window.dshHub.instances.list()
    if (!result.ok) throw new Error(result.message)
    return result.value[0]
  })
  expect(instance?.transport).toBe('local')
  expect(instance?.useDefaultSpace).toBe(false)

  const dialog = win.getByTestId('runtime-confirm-dialog')
  const download = win.getByTestId('runtime-confirm-download')
  await expect(download).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('runtime-confirm-body')).toContainText(
    `@deepseek-ai/dsh@${RUNTIME_FIXTURE_VERSION}`
  )
  await expect(win.getByTestId('runtime-confirm-registry')).toContainText(isolated.registry)
  await win.getByTestId('runtime-confirm-accept').click()

  const builds = win.getByTestId('runtime-confirm-builds')
  const packages = win.getByTestId('runtime-confirm-builds-list').getByRole('listitem')
  await expect(builds).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(packages).toHaveText([BUILD_FIXTURE_ID])
  const runtimeDir = join(isolated.dataDir, 'runtimes', `dsh-${RUNTIME_FIXTURE_VERSION}`)
  const incomplete = join(runtimeDir, 'installing.json')
  const buildMarker = join(isolated.dataDir, 'native-build-marker.json')
  const entryMarker = join(isolated.dataDir, 'runtime-entry-marker.jsonl')
  expect((await lstat(incomplete)).isFile()).toBe(true)
  await expect(lstat(buildMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await installedVersions()).toEqual([])
  expect(
    [
      ...new Set(
        isolated.requests
          .filter((item) => item.method === 'GET' && item.path.startsWith('/tarballs/'))
          .map((item) => item.path)
      )
    ].sort()
  ).toEqual(['/tarballs/dsh.tgz', '/tarballs/native-marker.tgz'])

  // A denied build remains incomplete, never executes the lifecycle, and cannot be reused.
  await win.getByTestId('runtime-confirm-cancel').click()
  await expect(dialog).toBeHidden()
  await expect.poll(runtimeStatus, { timeout: E2E_TIMEOUT.operation }).toBe('error')
  expect((await lstat(incomplete)).isFile()).toBe(true)
  await expect(lstat(buildMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await entryEvidence(entryMarker)).toEqual([])
  expect(await installedVersions()).toEqual([])
  expect(
    JSON.parse(await readFile(join(runtimeDir, 'pnpm-workspace.yaml'), 'utf8')).allowBuilds
  ).toEqual({})

  await expect(win.getByTestId('open-view-btn')).toBeEnabled()
  await win.getByTestId('open-view-btn').click()
  await expect(download).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('runtime-confirm-registry')).toContainText(isolated.registry)
  await win.getByTestId('runtime-confirm-accept').click()
  await expect(builds).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(packages).toHaveText([BUILD_FIXTURE_ID])
  await expect(lstat(buildMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  await win.getByTestId('runtime-confirm-accept').click()
  await expect(dialog).toBeHidden()

  // Installation evidence is independent of the stub entry's quiet exit (not a DSH server).
  await expect
    .poll(installedVersions, { timeout: E2E_TIMEOUT.operation })
    .toEqual([RUNTIME_FIXTURE_VERSION])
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
  const policy = JSON.parse(await readFile(join(runtimeDir, 'pnpm-workspace.yaml'), 'utf8'))
  expect(policy).toEqual({ packages: ['.'], allowBuilds: { [BUILD_FIXTURE_ID]: true } })
  const modules = JSON.parse(
    await readFile(join(runtimeDir, 'node_modules', '.modules.yaml'), 'utf8')
  )
  expect(modules.packageManager).toBe('pnpm@12.26.0')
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
  expect(await installedVersions()).toEqual([RUNTIME_FIXTURE_VERSION])
})
