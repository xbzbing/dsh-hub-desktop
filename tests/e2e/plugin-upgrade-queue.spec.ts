import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PluginOperationSnapshot } from '../../src/shared/contracts'
import { e2eDataDir } from './data-dir'
import {
  FAKE_PLUGIN_MANIFEST,
  launchPluginApp,
  openDetail,
  openUpgradeConfirmation,
  readMutations,
  seedInstance,
  seedPluginFixture,
  type PluginFixture
} from './plugins-fixture'
import { pluginArtifactBytes, pluginArtifactIntegrity } from './plugins-artifacts-fixture'
import { hasManagedPreparation } from './plugin-queue-setup'
import { E2E_TIMEOUT } from './timeouts'

const DATA_DIR = e2eDataDir('e2e-plugin-upgrade-queue')
const NAMES = ['demo-plugin', 'other-plugin', 'third-plugin'] as const
let app: ElectronApplication
let win: Page
let fixture: PluginFixture
let instanceId: string
let rendererErrors: string[]

/** 固定操作延迟由数据目录内控制文件提供，可随时清零而不依赖主进程环境快照。 */
async function setFixtureDelay(mutation: number, prepare = 0): Promise<void> {
  await writeFile(
    join(DATA_DIR, 'plugin-delay.json'),
    JSON.stringify({ mutation, prepare }),
    'utf8'
  )
}

/** 真实实例创建后补齐第三个插件的依赖、启用态与安装清单。 */
async function seedThirdPluginProfile(): Promise<void> {
  const profile = join(DATA_DIR, 'homes', instanceId, 'profiles', 'web')
  const packageFile = join(profile, 'package.json')
  const manifest = JSON.parse(await readFile(packageFile, 'utf8')) as {
    dependencies: Record<string, string>
    dsh: { profile: { bundles: string[] } }
  }
  manifest.dependencies['third-plugin'] = '1.0.0'
  manifest.dsh.profile.bundles.push('third-plugin')
  await writeFile(packageFile, JSON.stringify(manifest), 'utf8')
  const target = join(profile, 'node_modules', 'third-plugin')
  await mkdir(target, { recursive: true })
  await writeFile(
    join(target, 'package.json'),
    JSON.stringify({ ...FAKE_PLUGIN_MANIFEST, name: 'third-plugin' }),
    'utf8'
  )
}

/** 在首启前补齐离线包体映射，主进程只需读取一次完整资源集合。 */
async function seedThirdPluginArtifacts(): Promise<void> {
  const artifactFile = join(DATA_DIR, 'plugin-artifact-fixture.json')
  const artifacts = JSON.parse(await readFile(artifactFile, 'utf8')) as {
    json: Record<string, unknown>
    bytes: Record<string, string>
  }
  for (const registry of ['https://registry.npmjs.org', 'https://registry.npmmirror.com']) {
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
      const body = pluginArtifactBytes('third-plugin', version)
      const tarball = `${registry}/third-plugin/-/third-plugin-${version}.tgz`
      artifacts.json[`${registry}/third-plugin/${version}`] = {
        name: 'third-plugin',
        version,
        engines: { dsh: '>=0.1.7-rc.2' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        dist: {
          tarball,
          integrity: pluginArtifactIntegrity('third-plugin', version),
          shasum: createHash('sha1').update(body).digest('hex')
        }
      }
      artifacts.bytes[tarball] = body.toString('base64')
    }
  }
  await writeFile(artifactFile, JSON.stringify(artifacts), 'utf8')
}

test.beforeEach(async () => {
  rendererErrors = []
  fixture = await seedPluginFixture(DATA_DIR)
  await seedThirdPluginArtifacts()
  const launched = await launchPluginApp(DATA_DIR, {
    DSH_E2E_PLUGIN_SECOND: '1',
    DSH_E2E_PLUGIN_VERSION_CATALOG: '1',
    DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0'
  })
  app = launched.app
  win = launched.win
  win.on('pageerror', (error) => rendererErrors.push(error.message))
  // 准备阶段可取消、执行阶段慢：用例从「准备中」这个稳定状态起步，再由数据文件统一放行。
  await setFixtureDelay(20_000, 60_000)
  const settings = await win.evaluate(() =>
    window.dshHub.settings.update({ pluginSecurityCheck: false })
  )
  expect(settings.ok).toBe(true)
  instanceId = await seedInstance(win, DATA_DIR)
  await seedThirdPluginProfile()
  await win.reload()
  await openDetail(win)
  for (const name of NAMES) {
    await expect(win.getByTestId(`plugin-row-${name}`)).toBeVisible({
      timeout: E2E_TIMEOUT.operation
    })
    await win.getByTestId(`plugin-check-${name}`).click()
    await expect(win.getByTestId(`plugin-upgrade-${name}`)).toBeVisible({
      timeout: E2E_TIMEOUT.operation
    })
  }
})

test.afterEach(async () => {
  try {
    await setFixtureDelay(0)
  } finally {
    await app?.close()
    await rm(DATA_DIR, { recursive: true, force: true })
    expect(rendererErrors).toEqual([])
  }
})

async function snapshots(): Promise<PluginOperationSnapshot[]> {
  const result = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('Queue operation snapshots are required')
  return result.value
}

async function startDirect(version = '1.1.0'): Promise<void> {
  await openUpgradeConfirmation(win, 'demo-plugin', version)
  await win.getByTestId('upgrade-confirm-submit').click()
  // 后台按钮确认升级已派发；准备屏障保持活动状态，直到用例显式放行。
  await expect(win.getByTestId('upgrade-confirm-background')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await win.getByTestId('upgrade-confirm-background').click()
  await expect(win.getByTestId('upgrade-confirm-dialog')).toBeHidden()
  // 界面准备态早于子进程派发；等真实 store 命令到达受控屏障后再观察队列。
  await expect
    .poll(() => hasManagedPreparation(join(DATA_DIR, 'plugin-managed.jsonl')), {
      timeout: E2E_TIMEOUT.operation
    })
    .toBe(true)
}

async function enqueue(name: 'other-plugin' | 'third-plugin'): Promise<PluginOperationSnapshot> {
  const choice = win.getByTestId(`plugin-upgrade-${name}`)
  await expect(choice).toBeEnabled()
  await choice.click()
  const versions = win.getByTestId('plugin-version-dialog')
  await expect(versions).toBeVisible()
  await versions.locator('input[value="1.1.0"]').check()
  await win.getByTestId('plugin-version-continue').click()
  const dialog = win.getByTestId('queue-upgrade-confirm-dialog')
  await expect(dialog).toBeVisible()
  await expect(win.getByTestId('queue-upgrade-baseline')).toContainText('已检查快照', {
    timeout: E2E_TIMEOUT.operation
  })
  await expect(win.getByTestId('queue-upgrade-confirm-submit')).toBeEnabled()
  await win.getByTestId('queue-upgrade-confirm-submit').click()
  await expect(dialog).toBeHidden()
  await expect
    .poll(async () => (await snapshots()).find((item) => item.name === name)?.phase)
    .toBe('queued')
  return (await snapshots()).find((item) => item.name === name)!
}

/** 只改这个隔离数据目录内的延迟控制文件；改成 0 会同时释放已在等待的假命令。 */
async function finishPreparationSoon(): Promise<void> {
  await setFixtureDelay(0)
}

test('活动升级期间可确认两个缓存目标入队，刷新后主进程继续严格 FIFO', async () => {
  await startDirect()
  const second = await enqueue('other-plugin')
  const third = await enqueue('third-plugin')
  const before = await snapshots()
  expect(['preparing', 'removing', 'installing']).toContain(
    before.find((item) => item.name === 'demo-plugin')?.phase
  )
  expect([second.queuePosition, third.queuePosition]).toEqual([1, 2])
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  const managed = await readFile(join(DATA_DIR, 'plugin-managed.jsonl'), 'utf8')
  expect(managed).not.toContain('other-plugin@1.1.0')
  expect(managed).not.toContain('third-plugin@1.1.0')
  await expect(win.getByTestId('plugins-card').getByTestId('plugin-operation-panel')).toHaveCount(0)
  await expect(win.getByTestId('detail-logbar-body')).toContainText('demo-plugin@1.1.0')
  await expect(win.getByTestId('plugin-queue-summary')).toContainText('2')
  // 忙碌期刷新读回的是稳定清单快照：卡片里不再渲染快照日志行，结论只提示一次 toast。
  await win.getByTestId('plugins-refresh-btn').click()
  await expect(win.getByTestId('toast').filter({ hasText: '使用稳定清单快照' })).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await expect(win.getByTestId('plugins-inventory-cached')).toHaveCount(0)
  const header = win.getByTestId('plugins-card-header')
  await expect(header.getByTestId('plugin-queue-open')).toHaveText('安装队列（3）')
  await expect(header.getByTestId('plugin-operation-cancel')).toHaveCount(0)
  await expect(win.getByTestId('detail-logbar').getByTestId('plugin-operation-cancel')).toHaveCount(
    0
  )
  await expect(win.getByTestId('detail-logbar').getByTestId('plugin-queue-summary')).toHaveCount(0)
  const originalSize = await win.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    await expect(win.locator('html')).toHaveAttribute('data-theme', theme)
    for (const width of [1600, 1100, 900]) {
      await win.setViewportSize({ width, height: 900 })
      const layout = await header.evaluate((element) => {
        const heading = element.querySelector('h3')!
        const box = element.getBoundingClientRect()
        return {
          headingHeight: heading.getBoundingClientRect().height,
          headingLineHeight: parseFloat(getComputedStyle(heading).lineHeight),
          overflow: Array.from(element.querySelectorAll('button')).some((button) => {
            const rect = button.getBoundingClientRect()
            return rect.left < box.left - 1 || rect.right > box.right + 1
          })
        }
      })
      expect(layout.headingHeight).toBeLessThanOrEqual(layout.headingLineHeight + 1)
      expect(layout.overflow).toBe(false)
      await header.screenshot({
        path: test.info().outputPath(`queue-header-${theme}-${width}.png`)
      })
    }
  }
  await win.setViewportSize(originalSize)
  await header.getByTestId('plugin-queue-open').click()
  await expect(win.getByTestId('plugin-queue-dialog')).toContainText('other-plugin')
  await expect(win.getByTestId('plugin-queue-dialog')).toContainText('third-plugin')
  const dialogPanels = win.getByTestId('plugin-queue-dialog').getByTestId('plugin-operation-panel')
  await expect(dialogPanels).toHaveCount(3)
  await expect(
    dialogPanels.filter({ hasText: 'demo-plugin' }).getByTestId('plugin-operation-cancel')
  ).toBeVisible()
  await expect(win.getByTestId('plugin-queue-dialog')).toHaveCSS('opacity', '1')
  await win.screenshot({ path: test.info().outputPath('two-queued-upgrades.png') })
  await win.emulateMedia({ colorScheme: 'light' })
  await expect(win.locator('html')).toHaveAttribute('data-theme', 'light')
  await win.evaluate(() =>
    Promise.all(
      document.getAnimations().map((animation) => animation.finished.catch(() => undefined))
    )
  )
  await win.screenshot({ path: test.info().outputPath('two-queued-upgrades-light.png') })
  await win.emulateMedia({ colorScheme: 'dark' })
  await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark')
  await win.keyboard.press('Escape')
  await win.reload()
  await expect(win.getByTestId('view-detail')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('plugins-card')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('plugin-queue-summary')).toContainText('2')
  const restored = await snapshots()
  expect(
    restored.filter((item) => item.phase === 'queued').map((item) => item.operationId)
  ).toEqual([second.operationId, third.operationId])
  await finishPreparationSoon()
  await expect
    .poll(async () => (await snapshots()).filter((item) => item.phase === 'done').length, {
      timeout: E2E_TIMEOUT.operation
    })
    .toBe(3)
  expect(
    (await readMutations(fixture.mutationLog)).map((item) => [item.cmd, item.args[0]])
  ).toEqual([
    ['remove', 'demo-plugin'],
    ['add', 'demo-plugin@1.1.0'],
    ['remove', 'other-plugin'],
    ['add', 'other-plugin@1.1.0'],
    ['remove', 'third-plugin'],
    ['add', 'third-plugin@1.1.0']
  ])
  await expect(win.getByTestId('plugin-queue-summary')).toHaveCount(0)
  await expect(win.getByTestId('plugins-card').getByTestId('plugin-operation-panel')).toHaveCount(0)
})

test('未开始的排队项可以取消且不会预热、卸载或写入该插件', async () => {
  await startDirect()
  const second = await enqueue('other-plugin')
  await win.getByTestId('plugins-card-header').getByTestId('plugin-queue-open').click()
  const queued = win
    .getByTestId('plugin-queue-dialog')
    .getByTestId('plugin-operation-panel')
    .filter({
      hasText: second.operationId
    })
  await queued.getByTestId('plugin-operation-cancel').click()
  await expect
    .poll(
      async () => (await snapshots()).find((item) => item.operationId === second.operationId)?.phase
    )
    .toBe('cancelled')
  await win.keyboard.press('Escape')
  await win.getByTestId('plugins-card-header').getByTestId('plugin-queue-open').click()
  await win
    .getByTestId('plugin-queue-dialog')
    .getByTestId('plugin-operation-panel')
    .filter({ hasText: 'demo-plugin' })
    .getByTestId('plugin-operation-cancel')
    .click()
  await win.keyboard.press('Escape')
  await expect
    .poll(async () => (await snapshots()).find((item) => item.name === 'demo-plugin')?.phase)
    .toBe('cancelled')
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  const managed = await readFile(join(DATA_DIR, 'plugin-managed.jsonl'), 'utf8')
  expect(managed).not.toContain('other-plugin@1.1.0')
  await expect(win.getByTestId('plugin-row-other-plugin')).toContainText('1.0.0')
})

test('普通直接升级失败也暂停其后队列，手动继续只执行未开始的目标', async () => {
  await app.evaluate(() => {
    process.env.DSH_E2E_PLUGIN_FAIL_VERSION = '1.2.0'
  })
  await startDirect('1.2.0')
  const second = await enqueue('other-plugin')
  const third = await enqueue('third-plugin')
  await finishPreparationSoon()
  await expect
    .poll(async () => (await snapshots()).find((item) => item.name === 'demo-plugin')?.phase, {
      timeout: 120_000
    })
    .toBe('error')
  await expect
    .poll(async () => (await snapshots()).filter((item) => item.phase === 'paused').length)
    .toBe(2)
  expect((await readMutations(fixture.mutationLog)).map((item) => item.args[0])).toEqual([
    'demo-plugin',
    'demo-plugin@1.2.0',
    'demo-plugin@1.0.0'
  ])
  await win.getByTestId('plugins-card-header').getByTestId('plugin-queue-open').click()
  await expect(win.getByTestId('plugin-queue-resume')).toBeEnabled()
  await expect(win.getByTestId('plugin-queue-dialog')).toHaveCSS('opacity', '1')
  await win.screenshot({ path: test.info().outputPath('paused-queue.png') })
  await win.getByTestId('plugin-queue-resume').click()
  await win.keyboard.press('Escape')
  await expect
    .poll(
      async () =>
        (await snapshots()).filter(
          (item) =>
            [second.operationId, third.operationId].includes(item.operationId) &&
            item.phase === 'done'
        ).length,
      {
        timeout: E2E_TIMEOUT.operation
      }
    )
    .toBe(2)
  expect(
    (await readMutations(fixture.mutationLog)).filter((item) =>
      item.args[0]?.startsWith('demo-plugin')
    )
  ).toHaveLength(3)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
})

test('正常退出 Hub 取消未开始项，重新打开不会自动重放队列', async () => {
  await startDirect()
  const second = await enqueue('other-plugin')
  const third = await enqueue('third-plugin')
  await app.close()
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  const launched = await launchPluginApp(DATA_DIR, {
    DSH_E2E_PLUGIN_SECOND: '1',
    DSH_E2E_PLUGIN_VERSION_CATALOG: '1'
  })
  app = launched.app
  win = launched.win
  win.on('pageerror', (error) => rendererErrors.push(error.message))
  await openDetail(win)
  const restored = await snapshots()
  for (const id of [second.operationId, third.operationId]) {
    expect(restored.find((item) => item.operationId === id)?.phase).toBe('cancelled')
  }
  expect(restored.some((item) => ['queued', 'paused', 'preparing'].includes(item.phase))).toBe(
    false
  )
  await win.getByTestId('detail-logbar-more').click()
  await expect(win.getByTestId('plugin-queue-resume')).toHaveCount(0)
  await expect(win.getByTestId('plugins-card-header').getByTestId('plugin-queue-open')).toHaveCount(
    0
  )
  expect(await readMutations(fixture.mutationLog)).toEqual([])
})

test('第一项完成时，未关闭的第二项确认实时改为确认安装，提交仍只执行一次', async () => {
  await startDirect()
  await win.getByTestId('plugin-upgrade-other-plugin').click()
  const versions = win.getByTestId('plugin-version-dialog')
  await expect(versions).toBeVisible()
  await versions.locator('input[value="1.1.0"]').check()
  await win.getByTestId('plugin-version-continue').click()
  const dialog = win.getByTestId('queue-upgrade-confirm-dialog')
  const submit = dialog.getByTestId('queue-upgrade-confirm-submit')
  await expect(submit).toBeEnabled({ timeout: E2E_TIMEOUT.operation })
  await expect(submit).toHaveText('加入安装队列')
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  await finishPreparationSoon()
  await expect
    .poll(async () => (await snapshots()).find((item) => item.name === 'demo-plugin')?.phase)
    .toBe('done')
  // 终态历史不算活动队列；保持原弹窗和精确版本，不能重新取数或重新授权。
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-label', '确认安装')
  await expect(submit).toHaveText('确认安装')
  await expect(submit).toBeEnabled()
  await expect(dialog.getByTestId('install-confirm-version')).toContainText('1.1.0')
  await dialog.screenshot({ path: test.info().outputPath('empty-queue-confirm-install.png') })
  await submit.click()
  await expect(dialog).toBeHidden()
  await expect
    .poll(async () => (await snapshots()).find((item) => item.name === 'other-plugin')?.phase)
    .toBe('done')
  expect((await snapshots()).filter((item) => item.name === 'other-plugin')).toHaveLength(1)
  expect(
    (await readMutations(fixture.mutationLog)).map((item) => [item.cmd, item.args[0]])
  ).toEqual([
    ['remove', 'demo-plugin'],
    ['add', 'demo-plugin@1.1.0'],
    ['remove', 'other-plugin'],
    ['add', 'other-plugin@1.1.0']
  ])
  await expect(win.getByTestId('plugins-card-header').getByTestId('plugin-queue-open')).toHaveCount(
    0
  )
})

test('安装期间检查按钮禁用，忙碌原因只在悬停气泡显示，完成后恢复检查', async () => {
  await startDirect()
  await win.setViewportSize({ width: 1440, height: 900 })
  const list = win.getByTestId('plugin-list')
  const heading = win.getByTestId('plugins-card-header').getByRole('heading', { name: '插件管理' })
  const reason = '此 profile 正在执行插件操作'
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    await expect(win.locator('html')).toHaveAttribute('data-theme', theme)
    // 不删除正常检查结果，只去掉每行重复的忙碌状态正文。
    await expect(list.locator('.plugin-status-inline').filter({ hasText: reason })).toHaveCount(0)
    for (const name of NAMES) {
      const button = win.getByTestId(`plugin-check-${name}`)
      const tip = button.locator('..').getByRole('tooltip')
      await expect(button).toBeDisabled()
      await heading.hover()
      await expect(tip).toHaveCSS('opacity', '0')
      await button.hover()
      await expect(tip).toHaveCSS('opacity', '1')
      await expect(tip).toHaveText(reason)
      await expect(button).toHaveAttribute('aria-describedby', (await tip.getAttribute('id'))!)
    }
    await list.screenshot({ path: test.info().outputPath(`check-busy-tooltip-${theme}.png`) })
    await heading.hover()
    const tips = list.getByRole('tooltip').filter({ hasText: reason })
    for (const tip of await tips.all()) await expect(tip).toHaveCSS('opacity', '0')
    await list.screenshot({ path: test.info().outputPath(`quiet-busy-rows-${theme}.png`) })
  }
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  await finishPreparationSoon()
  await expect
    .poll(async () => (await snapshots()).find((item) => item.name === 'demo-plugin')?.phase)
    .toBe('done')
  for (const name of NAMES) {
    const button = win.getByTestId(`plugin-check-${name}`)
    await expect(button).toBeEnabled({ timeout: E2E_TIMEOUT.operation })
    await expect(button.locator('..').getByRole('tooltip')).not.toHaveText(reason)
  }
  expect(
    (await readMutations(fixture.mutationLog)).map((item) => [item.cmd, item.args[0]])
  ).toEqual([
    ['remove', 'demo-plugin'],
    ['add', 'demo-plugin@1.1.0']
  ])
})
