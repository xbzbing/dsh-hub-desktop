import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import type { PluginOperationSnapshot } from '../../src/shared/contracts'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { e2eDataDir } from './data-dir'
import {
  launchPluginApp,
  openDetail,
  openUpgradeConfirmation,
  readMutations,
  seedInstance,
  seedPluginFixture,
  type PluginFixture
} from './plugins-fixture'
import { E2E_TIMEOUT } from './timeouts'

const DATA_DIR = e2eDataDir('e2e-plugin-operation-feedback')
const ENV = {
  DSH_E2E_PLUGIN_VERSION_CATALOG: '1',
  DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '0',
  DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0',
  DSH_E2E_PLUGIN_FAIL_VERSION: '1.2.0'
}
let app: ElectronApplication
let win: Page
let fixture: PluginFixture
let instanceId: string
let rendererErrors: string[]

/** 仅控制隔离假命令；变更阶段无中间态断言，不需要人为延迟。 */
async function setPreparationDelay(prepare: number): Promise<void> {
  await writeFile(
    join(DATA_DIR, 'plugin-delay.json'),
    JSON.stringify({ prepare, mutation: 0 }),
    'utf8'
  )
}

/** 保持准备态直到显式放行；沿用单例预算兜底，不扩大测试超时。 */
async function holdPreparation(): Promise<void> {
  await setPreparationDelay(E2E_TIMEOUT.test)
}

async function releasePreparation(): Promise<void> {
  await setPreparationDelay(0)
}

test.beforeEach(async () => {
  rendererErrors = []
  fixture = await seedPluginFixture(DATA_DIR)
  await releasePreparation()
  await launch()
  instanceId = await seedInstance(win, DATA_DIR)
  const result = await win.evaluate(() =>
    window.dshHub.settings.update({ pluginSecurityCheck: false })
  )
  expect(result.ok).toBe(true)
  await win.reload()
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
})
test.afterEach(async () => {
  await app?.close()
  expect(rendererErrors).toEqual([])
})

async function launch(): Promise<void> {
  const launched = await launchPluginApp(DATA_DIR, ENV)
  app = launched.app
  win = launched.win
  win.on('pageerror', (error) => rendererErrors.push(error.message))
}

/** Record every error toast, including those dismissed before the final assertions. */
function monitorErrorToasts(): void {
  const target = window as unknown as { __errorToasts: string[] }
  target.__errorToasts = []
  const recorded = new Set<Element>()
  new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of Array.from(change.addedNodes)) {
        if (!(node instanceof Element)) continue
        const toasts = node.matches('.toast.t-err')
          ? [node]
          : Array.from(node.querySelectorAll('.toast.t-err'))
        for (const toast of toasts) {
          if (recorded.has(toast)) continue
          recorded.add(toast)
          target.__errorToasts.push(toast.textContent ?? '')
        }
      }
    }
  }).observe(document, { childList: true, subtree: true })
}

async function trackFeedback(): Promise<void> {
  await win.addInitScript(monitorErrorToasts)
  await win.evaluate(monitorErrorToasts)
}

async function errorToasts(): Promise<string[]> {
  return win.evaluate(() => (window as unknown as { __errorToasts: string[] }).__errorToasts)
}

// 升级/安装对话框也渲染在卡片根节点内，列表日志只能按列表容器统计。
const listPanels = () => win.getByTestId('plugin-list').getByTestId('plugin-operation-panel')

const logPanel = () => win.getByTestId('detail-logbar').getByTestId('plugin-operation-panel')

/**
 * 准备阶段的详情要等预检开始才会写入：轮询先看到相位行，再看到「相位 + 详情」行，
 * 两条都是合法历史。这里校验同一签名的行没有被重复追加（时间戳不同，只比较消息文本）。
 */
async function expectPrepareLogNotAccumulated(): Promise<void> {
  const progressLines = win
    .getByTestId('log-more-body')
    .locator('.detail-logmore__line')
    .filter({ hasText: 'demo-plugin@1.2.0 · 准备资源与核验' })
  await expect
    .poll(async () => {
      const messages = (await progressLines.allInnerTexts()).map((line) =>
        line.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s+/, '')
      )
      if (messages.length === 0) return 'missing'
      return new Set(messages).size === messages.length ? 'unique' : 'duplicated'
    })
    .toBe('unique')
}

test('foreground installation keeps dialog and log feedback without an extra toast, including after reload', async () => {
  await trackFeedback()
  await win.getByTestId('plugins-install-btn').click()
  await win.getByTestId('install-plugin-input').fill('demo-plugin@1.2.0')
  await win.getByTestId('install-plugin-submit').click()
  await expect(win.getByTestId('install-confirm-version')).toContainText('1.2.0', {
    timeout: E2E_TIMEOUT.operation
  })
  await expect(win.getByTestId('install-plugin-submit')).toBeEnabled()
  await holdPreparation()
  await win.getByTestId('install-plugin-submit').click()
  const dialog = win.getByTestId('install-plugin-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('plugin-operation-panel')).toContainText('准备资源与核验')
  await expect(win.getByTestId('install-plugin-submit')).toBeDisabled()
  expect(await errorToasts()).toEqual([])
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  await releasePreparation()
  await expect(win.getByTestId('install-plugin-error')).toContainText('已恢复旧版本', {
    timeout: E2E_TIMEOUT.operation
  })
  await expect(win.getByTestId('detail-logbar-body')).toContainText('插件安装失败')
  expect(await errorToasts()).toEqual([])
  await expect(listPanels()).toHaveCount(0)
  await win.reload()
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
  await expect(listPanels()).toHaveCount(0)
  expect(await errorToasts()).toEqual([])
  await expect(win.locator('.toast.t-err')).toHaveCount(0)
  await expect(win.getByTestId('detail-logbar-body')).not.toContainText('插件安装失败')
})

for (const recovery of ['renderer reload', 'page remount'] as const) {
  test(`in-flight ${recovery} reports a new failure once without accumulating list history`, async () => {
    await trackFeedback()
    await win.getByTestId('plugin-check-demo-plugin').click()
    await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toBeVisible({
      timeout: E2E_TIMEOUT.operation
    })
    await openUpgradeConfirmation(win, 'demo-plugin', '1.2.0')
    await expect(win.getByTestId('upgrade-confirm-submit')).toBeEnabled({
      timeout: E2E_TIMEOUT.operation
    })
    await holdPreparation()
    await win.getByTestId('upgrade-confirm-submit').click()
    await expect(
      win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
    ).toContainText('准备资源与核验')
    await win.getByTestId('upgrade-confirm-background').click()
    await expect(listPanels()).toHaveCount(0)
    await expect(logPanel()).toContainText('demo-plugin@1.2.0 · 准备资源与核验')
    const snapshots = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
    expect(snapshots.ok).toBe(true)
    if (!snapshots.ok) throw new Error('Operation snapshots are required for in-flight recovery')
    const operation = snapshots.value.find(
      (item) => item.name === 'demo-plugin' && item.targetVersion === '1.2.0' && item.canCancel
    )
    expect(operation?.phase).toBe('preparing')
    const operationId = operation!.operationId
    await expect(logPanel().locator('.num')).toHaveCount(0)
    await expect(logPanel()).not.toContainText(operationId)
    if (recovery === 'renderer reload') await win.reload()
    else {
      await win.getByTestId('brand').click()
      await expect(win.getByTestId('view-home')).toBeVisible()
    }
    await openDetail(win)
    await expect(listPanels()).toHaveCount(0)
    await expect(logPanel()).toContainText('demo-plugin@1.2.0 · 准备资源与核验')
    await expect(logPanel()).not.toContainText(operationId)
    await win.getByTestId('detail-logbar-more').click()
    const fullPanel = win.getByTestId('log-more-body').getByTestId('plugin-operation-panel')
    await expect(fullPanel.locator('.num')).toHaveText(operationId)
    await expect(fullPanel).toContainText('demo-plugin')
    await expect(fullPanel).toContainText('1.2.0')
    if (operation!.detail) await expect(fullPanel).toContainText(operation!.detail)
    await expectPrepareLogNotAccumulated()
    await win.keyboard.press('Escape')
    await expect(win.getByTestId('log-more')).toBeHidden()
    await expect(win.getByTestId('plugins-install-btn')).toBeDisabled()
    expect(await readMutations(fixture.mutationLog)).toEqual([])
    await releasePreparation()
    await expect(win.getByTestId('detail-logbar-body')).toContainText('已恢复旧版本', {
      timeout: E2E_TIMEOUT.operation
    })
    await expect.poll(errorToasts).toEqual([expect.stringContaining('已恢复旧版本')])
    await expect(listPanels()).toHaveCount(0)
    await expect(logPanel()).toHaveCount(0)
    await expect(win.getByTestId('plugins-install-btn')).toBeEnabled()
    await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
    await win.getByTestId('detail-logbar-more').click()
    await expect(
      win.getByTestId('log-more-body').locator('p').filter({ hasText: '升级失败' })
    ).toHaveCount(1)
    await expectPrepareLogNotAccumulated()
    await win.keyboard.press('Escape')
    await win.getByTestId('brand').click()
    await expect(win.getByTestId('view-home')).toBeVisible()
    await openDetail(win)
    await expect(listPanels()).toHaveCount(0)
    expect(await errorToasts()).toEqual([expect.stringContaining('已恢复旧版本')])
    expect((await readMutations(fixture.mutationLog)).map((mutation) => mutation.cmd)).toEqual([
      'remove',
      'add',
      'add'
    ])
    await win.reload()
    await openDetail(win)
    await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
    await expect(listPanels()).toHaveCount(0)
    expect(await errorToasts()).toEqual([])
    await expect(win.locator('.toast.t-err')).toHaveCount(0)
    await expect(win.getByTestId('detail-logbar-body')).not.toContainText('升级失败')
  })
}

test('application restart recovers interrupted install, upgrade and removal once, then reloads stay quiet', async () => {
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('view-home')).toBeVisible()
  await app.close()
  const interrupted: PluginOperationSnapshot[] = (['install', 'upgrade', 'remove'] as const).map(
    (kind) => ({
      operationId: randomUUID(),
      instanceId,
      name: 'demo-plugin',
      kind,
      targetVersion: kind === 'remove' ? null : '1.2.0',
      phase: 'preparing',
      canCancel: true,
      detail: null,
      error: null,
      result: null,
      updatedAt: new Date().toISOString()
    })
  )
  const operationsDir = join(DATA_DIR, 'plugin-operations')
  await mkdir(operationsDir, { recursive: true })
  await writeFile(join(operationsDir, `${instanceId}.json`), JSON.stringify(interrupted), 'utf8')
  await launch()
  await trackFeedback()
  await openDetail(win)
  await expect
    .poll(errorToasts)
    .toEqual([
      expect.stringContaining('安装失败：上次操作被中断'),
      expect.stringContaining('升级失败：上次操作被中断'),
      expect.stringContaining('卸载失败：上次操作被中断')
    ])
  const result = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('Recovered operation snapshots are required')
  expect(result.value.map((snapshot) => [snapshot.operationId, snapshot.phase])).toEqual(
    interrupted.map((snapshot) => [snapshot.operationId, 'error'])
  )
  await expect(listPanels()).toHaveCount(0)
  await win.getByTestId('detail-logbar-more').click()
  await expect(
    win.getByTestId('log-more-body').locator('p').filter({ hasText: '上次操作被中断' })
  ).toHaveCount(3)
  await win.keyboard.press('Escape')
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  await win.reload()
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
  await expect(listPanels()).toHaveCount(0)
  expect(await errorToasts()).toEqual([])
  await expect(win.locator('.toast.t-err')).toHaveCount(0)
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('view-home')).toBeVisible()
  await app.close()
  await launch()
  await trackFeedback()
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
  await expect(listPanels()).toHaveCount(0)
  expect(await errorToasts()).toEqual([])
  await expect(win.locator('.toast.t-err')).toHaveCount(0)
  await expect(win.getByTestId('detail-logbar-body')).not.toContainText('上次操作被中断')
})
