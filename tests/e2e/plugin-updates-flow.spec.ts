import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { e2eDataDir } from './data-dir'
import {
  launchPluginApp,
  openDetail,
  readMutations,
  seedInstance,
  seedPluginFixture,
  type PluginFixture
} from './plugins-fixture'
import { E2E_TIMEOUT } from './timeouts'

const DATA_DIR = e2eDataDir('e2e-plugin-updates-flow')
const ENV = {
  DSH_E2E_PLUGIN_VERSION_CATALOG: '1',
  DSH_E2E_PLUGIN_SECOND: '1',
  DSH_E2E_PLUGIN_LOCAL: '1',
  DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '1500',
  DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '1500'
}
let app: ElectronApplication
let win: Page
let fixture: PluginFixture
let instanceId: string

test.beforeEach(async () => {
  fixture = await seedPluginFixture(DATA_DIR)
  const launched = await launchPluginApp(DATA_DIR, ENV)
  app = launched.app
  win = launched.win
  instanceId = await seedInstance(win, DATA_DIR)
  const settings = await win.evaluate(() =>
    window.dshHub.settings.update({ pluginSecurityCheck: false })
  )
  expect(settings.ok).toBe(true)
  await win.reload()
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
})
test.afterEach(async () => {
  await app?.close()
})

async function viewsFor(name: string): Promise<number> {
  const text = await readFile(join(DATA_DIR, 'plugin-views.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[] })
    .filter((call) => call.args[0] === name || call.args[0]?.startsWith(`${name}@`)).length
}

async function selectVersion(version: string, running = false): Promise<void> {
  await win.getByTestId('plugin-check-demo-plugin').click()
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await win.getByTestId('plugin-upgrade-demo-plugin').click()
  const versions = win.getByTestId('plugin-version-dialog')
  await expect(versions).toBeVisible()
  await versions.locator(`input[type=radio][value="${version}"]`).check()
  await win.getByTestId('plugin-version-continue').click()
  await expect(win.getByTestId('upgrade-confirm-dialog')).toBeVisible()
  await expect(win.getByTestId('install-confirm-version')).toContainText(version)
  if (!running)
    await expect(win.getByTestId('upgrade-confirm-submit')).toBeEnabled({
      timeout: E2E_TIMEOUT.operation
    })
}

test('real Electron controls share dimensions in both themes; disabled and source states remain readable', async () => {
  const testInfo = test.info()
  await win.getByTestId('plugin-toggle-demo-plugin').click()
  await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
    'aria-checked',
    'false'
  )
  await win.getByTestId('plugin-check-demo-plugin').click()
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toHaveText('选择版本', {
    timeout: E2E_TIMEOUT.operation
  })
  await expect(win.getByTestId('plugin-source-state-local-plugin')).toHaveText('本地维护')
  await expect(win.getByTestId('plugin-check-local-plugin')).toHaveCount(0)
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    const dimensions = await Promise.all(
      [
        'plugin-check-demo-plugin',
        'plugin-upgrade-demo-plugin',
        'plugin-version-lock-demo-plugin'
      ].map(async (id) => {
        const button = win.getByTestId(id)
        const box = await button.boundingBox()
        const style = await button.evaluate((element) => {
          const css = getComputedStyle(element)
          return { font: css.fontSize, padding: css.padding }
        })
        expect(box).not.toBeNull()
        return { height: box!.height, ...style }
      })
    )
    expect(new Set(dimensions.map((item) => item.height)).size).toBe(1)
    expect(new Set(dimensions.map((item) => item.font)).size).toBe(1)
    expect(new Set(dimensions.map((item) => item.padding)).size).toBe(1)
    expect(dimensions[0]!.height).toBeGreaterThanOrEqual(27)
    await testInfo.attach(`button-dimensions-${theme}`, {
      body: JSON.stringify(dimensions),
      contentType: 'application/json'
    })
    await writeFile(
      testInfo.outputPath(`button-dimensions-${theme}.json`),
      JSON.stringify(dimensions, null, 2),
      'utf8'
    )
    await win
      .getByTestId('plugins-card')
      .screenshot({ path: testInfo.outputPath(`plugins-${theme}.png`) })
  }
  const list = win.getByTestId('plugin-list')
  await expect(list.locator('.plugin-row').first()).toHaveAttribute(
    'data-testid',
    'plugin-row-other-plugin'
  )
})

test('version lock persists across restart, suppresses all checks, and unlocking does not query', async () => {
  await win.getByTestId('plugin-version-lock-demo-plugin').click()
  await expect(win.getByTestId('plugin-version-lock-demo-plugin')).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(win.getByTestId('plugin-check-demo-plugin')).toHaveCount(0)
  const baseline = await viewsFor('demo-plugin')
  const blocked = await win.evaluate(
    (id) => window.dshHub.plugin.check(id, 'demo-plugin'),
    instanceId
  )
  expect(blocked.ok).toBe(false)
  await win.getByTestId('plugins-check-all-btn').click()
  await expect(win.getByTestId('plugins-batch-summary')).toContainText(
    '跳过锁定 1 / 来源不支持 1',
    { timeout: E2E_TIMEOUT.operation }
  )
  expect(await viewsFor('demo-plugin')).toBe(baseline)
  await app.close()
  const relaunched = await launchPluginApp(DATA_DIR, ENV)
  app = relaunched.app
  win = relaunched.win
  await openDetail(win)
  await expect(win.getByTestId('plugin-version-lock-demo-plugin')).toHaveAttribute(
    'aria-pressed',
    'true',
    { timeout: E2E_TIMEOUT.operation }
  )
  await win.getByTestId('plugin-version-lock-demo-plugin').click()
  await expect(win.getByTestId('plugin-check-demo-plugin')).toBeEnabled()
  expect(await viewsFor('demo-plugin')).toBe(baseline)
})

test('selecting a non-latest version installs it exactly and keeps disabled state', async () => {
  await win.getByTestId('plugin-toggle-demo-plugin').click()
  await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
    'aria-checked',
    'false'
  )
  await selectVersion('1.1.0')
  const consent = win.getByTestId('upgrade-confirm-stop-consent')
  await expect(consent).not.toBeChecked()
  await expect(win.getByTestId('upgrade-confirm-dialog')).toContainText('停止此 Hub 托管实例')
  await win.getByTestId('upgrade-confirm-submit').click()
  const panel = win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
  await expect(panel).toContainText('准备资源与核验', { timeout: 10_000 })
  await expect(panel).toContainText('移除旧版本', { timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('upgrade-confirm-dialog')).toBeHidden({
    timeout: E2E_TIMEOUT.operation
  })
  const mutations = await readMutations(fixture.mutationLog)
  expect(mutations.map((item) => item.cmd)).toEqual(['remove', 'add'])
  expect(mutations[1]?.args).toContain('demo-plugin@1.1.0')
  expect(mutations[1]?.args).toContain('--save-exact')
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.1.0')
  await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
    'aria-checked',
    'false'
  )
  const profile = JSON.parse(
    await readFile(join(DATA_DIR, 'homes', instanceId, 'profiles', 'web', 'package.json'), 'utf8')
  ) as { dependencies: Record<string, string>; dsh: { profile: { bundles: string[] } } }
  expect(profile.dependencies['demo-plugin']).toBe('1.1.0')
  expect(profile.dsh.profile.bundles).not.toContain('demo-plugin')
})

test('preparation cancellation finishes without removing the installed plugin', async () => {
  await selectVersion('1.1.0')
  await win.getByTestId('upgrade-confirm-submit').click()
  const panel = win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
  await expect(panel.getByTestId('plugin-operation-cancel')).toBeVisible({ timeout: 10_000 })
  await panel.getByTestId('plugin-operation-cancel').click()
  await expect(panel).toContainText('已取消', { timeout: E2E_TIMEOUT.operation })
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
})

test('failed installation rolls back the original version without enabling a disabled plugin', async () => {
  await app.close()
  const launched = await launchPluginApp(DATA_DIR, { ...ENV, DSH_E2E_PLUGIN_FAIL_VERSION: '1.2.0' })
  app = launched.app
  win = launched.win
  await openDetail(win)
  await win.getByTestId('plugin-toggle-demo-plugin').click()
  await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
    'aria-checked',
    'false'
  )
  await selectVersion('1.2.0')
  await win.getByTestId('upgrade-confirm-submit').click()
  await expect(win.getByTestId('upgrade-confirm-error')).toContainText('已恢复旧版本', {
    timeout: E2E_TIMEOUT.operation
  })
  const mutations = await readMutations(fixture.mutationLog)
  expect(mutations.map((item) => item.cmd)).toEqual(['remove', 'add', 'add'])
  expect(mutations.at(-1)?.args[0]).toBe('demo-plugin@1.0.0')
  const profile = JSON.parse(
    await readFile(join(DATA_DIR, 'homes', instanceId, 'profiles', 'web', 'package.json'), 'utf8')
  ) as { dependencies: Record<string, string>; dsh: { profile: { bundles: string[] } } }
  expect(profile.dependencies['demo-plugin']).toBe('1.0.0')
  expect(profile.dsh.profile.bundles).not.toContain('demo-plugin')
})

test('running managed instance requires explicit stop consent and reports the real stopping phase', async () => {
  const beforeStart = await win.evaluate((id) => window.dshHub.instances.get(id), instanceId)
  expect(beforeStart.ok).toBe(true)
  if (!beforeStart.ok || beforeStart.value?.transport !== 'local')
    throw new Error('Missing isolated local fixture instance')
  expect(beforeStart.value.launcher).toBeNull()
  expect(beforeStart.value.runCommand).toBeNull()
  const started = await win.evaluate(
    async (id) =>
      new Promise<{
        status: string
        runtimeSource: string | undefined
        command: string | undefined
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          unsubscribe()
          reject(new Error('Fixture runtime did not become ready'))
        }, 20_000)
        const unsubscribe = window.dshHub.onInstanceStatus((event) => {
          if (event.id !== id || (event.status !== 'running' && event.status !== 'error')) return
          clearTimeout(timer)
          unsubscribe()
          resolve({
            status: event.status,
            runtimeSource: event.runtimeSource,
            command: event.command
          })
        })
        void window.dshHub.runtime.start(id).then((result) => {
          if (!result.ok) {
            clearTimeout(timer)
            unsubscribe()
            reject(new Error(result.message))
          }
        })
      }),
    instanceId
  )
  expect(started.status).toBe('running')
  expect(started.runtimeSource).toBe('hub')
  const afterStart = await win.evaluate((id) => window.dshHub.instances.get(id), instanceId)
  expect(afterStart.ok).toBe(true)
  if (!afterStart.ok || afterStart.value?.transport !== 'local')
    throw new Error('Missing started local fixture instance')
  expect(afterStart.value.launcher).toBeNull()
  expect(afterStart.value.runCommand).toBe(started.command)
  // 记录实时状态：fixture 的 dsh 子进程若在交互期间退出，提交前要先把它拉回来，
  // 否则测的就不是「运行中实例的停止确认」。
  await win.evaluate((id) => {
    const target = window as unknown as { __hubStatus?: Record<string, string> }
    target.__hubStatus = {}
    window.dshHub.onInstanceStatus((event) => {
      if (!target.__hubStatus) return
      target.__hubStatus[event.id] = event.status
    })
    void id
  }, instanceId)
  const currentStatus = (): Promise<string | undefined> =>
    win.evaluate(
      (id) => (window as unknown as { __hubStatus?: Record<string, string> }).__hubStatus?.[id],
      instanceId
    )
  await selectVersion('1.1.0', true)
  if ((await currentStatus()) !== 'running') {
    await win.evaluate((id) => window.dshHub.runtime.start(id), instanceId)
    await expect.poll(currentStatus, { timeout: E2E_TIMEOUT.operation }).toBe('running')
  }
  const submit = win.getByTestId('upgrade-confirm-submit')
  const consent = win.getByTestId('upgrade-confirm-stop-consent')
  await expect(consent).not.toBeChecked()
  await expect(submit).toBeDisabled()
  await consent.check()
  await expect(submit).toBeEnabled()
  await submit.click()
  const panel = win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
  // POSIX 上 fixture 收到 SIGTERM 后还要 1.5s 收尾，停止阶段稳定可观测；
  // Windows 的停止是 taskkill 直接结束进程，阶段可能在一次渲染内结束，改由「pid 已消失」判定。
  if (process.platform !== 'win32') {
    await expect(panel).toContainText('停止实例', { timeout: E2E_TIMEOUT.operation })
  }
  await expect(win.getByTestId('upgrade-confirm-dialog')).toBeHidden({
    timeout: E2E_TIMEOUT.operation
  })
  const events = (await readFile(join(DATA_DIR, 'plugin-runtime.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; pid?: number })
  expect(events.map((event) => event.event)).toContain('running')
  // POSIX 上进程收到 SIGTERM 会先写 stopped 再退出；Windows 的停止是 taskkill 直接结束进程，
  // 拿不到收尾回执，所以按「真实 pid 已经不在了」判定，两种平台都覆盖进程真的停掉。
  if (process.platform !== 'win32') expect(events.map((event) => event.event)).toContain('stopped')
  const runningPid = events.filter((event) => event.event === 'running').at(-1)?.pid
  expect(typeof runningPid).toBe('number')
  const stillAlive = await app.evaluate((_electron, pid) => {
    try {
      process.kill(pid as number, 0)
      return true
    } catch {
      return false
    }
  }, runningPid)
  expect(stillAlive).toBe(false)
  expect((await readMutations(fixture.mutationLog)).map((mutation) => mutation.cmd)).toEqual([
    'remove',
    'add'
  ])
})
