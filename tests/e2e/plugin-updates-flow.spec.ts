import { expect, test as base } from '@playwright/test'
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
import { seedPluginWrappers } from './plugin-wrapper-fixture'

const DATA_DIR = e2eDataDir('e2e-plugin-updates-flow')
const ENV = {
  DSH_E2E_PLUGIN_VERSION_CATALOG: '1',
  DSH_E2E_PLUGIN_SECOND: '1',
  DSH_E2E_PLUGIN_LOCAL: '1',
  DSH_E2E_PLUGIN_NO_UPDATE: 'other-plugin',
  DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '0',
  DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0'
}
const test = base.extend<{
  fixtureEnv: NodeJS.ProcessEnv
  wrapperLauncher: 'dush' | 'duush' | null
}>({
  fixtureEnv: [{}, { option: true }],
  wrapperLauncher: [null, { option: true }]
})
let app: ElectronApplication
let win: Page
let fixture: PluginFixture
let instanceId: string
let rendererErrors: string[]

test.beforeEach(async ({ fixtureEnv, wrapperLauncher }) => {
  rendererErrors = []
  fixture = await seedPluginFixture(DATA_DIR)
  const wrappers = wrapperLauncher === null ? {} : await seedPluginWrappers(DATA_DIR)
  const launched = await launchPluginApp(DATA_DIR, { ...ENV, ...fixtureEnv, ...wrappers })
  app = launched.app
  win = launched.win
  win.on('pageerror', (error) => rendererErrors.push(error.message))
  const settings = await win.evaluate(() =>
    window.dshHub.settings.update({ pluginSecurityCheck: false })
  )
  expect(settings.ok).toBe(true)
  instanceId = await seedInstance(win, DATA_DIR)
  if (wrapperLauncher !== null) {
    const edited = await win.evaluate(
      ({ id, launcher }) => window.dshHub.instances.update(id, { launcher }),
      { id: instanceId, launcher: wrapperLauncher }
    )
    expect(edited.ok).toBe(true)
  }
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
})
test.afterEach(async () => {
  try {
    await setFixtureDelay(0)
  } finally {
    await app?.close()
    expect(rendererErrors).toEqual([])
  }
})

/** 只在所需阶段保持假命令；断言完成后立即放行所有后续命令。 */
async function setFixtureDelay(mutation: number, prepare = 0): Promise<void> {
  await writeFile(
    join(DATA_DIR, 'plugin-delay.json'),
    JSON.stringify({ mutation, prepare }),
    'utf8'
  )
}

async function viewsFor(name: string): Promise<number> {
  const text = await readFile(join(DATA_DIR, 'plugin-views.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[] })
    .filter((call) => call.args[0] === name || call.args[0]?.startsWith(`${name}@`)).length
}

async function selectVersion(version: string): Promise<void> {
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
  await expect(win.getByTestId('upgrade-confirm-stop-consent')).toHaveCount(0)
  await expect(win.getByTestId('upgrade-confirm-submit')).toBeEnabled({
    timeout: E2E_TIMEOUT.operation
  })
}

test('plugin headers highlight on hover without tinting expanded details or shifting controls', async () => {
  const row = win.getByTestId('plugin-row-demo-plugin')
  const otherRow = win.getByTestId('plugin-row-other-plugin')
  const head = row.locator('.plugin-row-head')
  const otherHead = otherRow.locator('.plugin-row-head')
  const expand = win.getByTestId('plugin-expand-demo-plugin')
  const toggle = win.getByTestId('plugin-toggle-demo-plugin')
  const lock = win.getByTestId('plugin-version-lock-demo-plugin')
  const search = win.getByTestId('plugins-filter-input')
  const lockGeometry = () =>
    lock.evaluate((element) => {
      const list = element.closest('.plugin-list')
      if (!list) throw new Error('Plugin list is required for layout verification')
      const button = element.getBoundingClientRect()
      const parent = list.getBoundingClientRect()
      return {
        width: button.width,
        height: button.height,
        x: button.x - parent.x,
        y: button.y - parent.y
      }
    })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await expect(row).toHaveClass(/plugin-row--disabled/)
  await expand.click()
  const detail = win.getByTestId('plugin-detail-demo-plugin')
  await expect(detail).toBeVisible()
  const mutations = await readMutations(fixture.mutationLog)
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    const highlight = theme === 'light' ? 'rgb(237, 246, 255)' : 'rgb(23, 58, 93)'
    for (const width of [900, 1100]) {
      await win.setViewportSize({ width, height: 900 })
      await search.focus()
      await search.hover()
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      const baseline = await lockGeometry()
      for (const trigger of [expand, toggle, lock, win.getByTestId('plugin-remove-demo-plugin')]) {
        await trigger.hover()
        await expect(head).toHaveCSS('background-color', highlight)
        await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
        await expect(detail).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
        await expect(otherRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
        await expect(otherHead).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
        expect(await lockGeometry()).toEqual(baseline)
      }
      await expect(lock.locator('..').getByRole('tooltip')).toHaveCSS('opacity', '0')
      await win.getByTestId('plugin-toggle-other-plugin').hover()
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(head).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(otherHead).toHaveCSS('background-color', highlight)
      await expect(otherRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await search.hover()
      await expand.focus()
      await win.keyboard.press('Tab')
      await expect(toggle).toBeFocused()
      await expect(row).toHaveCSS('background-color', highlight)
      await expect(otherRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await lock.hover()
      const lockTip = lock.locator('..').getByRole('tooltip')
      await expect(lockTip).toHaveCSS('opacity', '1')
      const tipBox = await lockTip.boundingBox()
      expect(tipBox).not.toBeNull()
      expect(tipBox!.x).toBeGreaterThanOrEqual(0)
      expect(tipBox!.x + tipBox!.width).toBeLessThanOrEqual(width)
      expect(tipBox!.y).toBeGreaterThanOrEqual(0)
      await win.getByTestId('plugins-card').screenshot({
        path: test.info().outputPath(`row-hover-${theme}-${width}.png`)
      })
      await search.focus()
      await search.hover()
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await detail.hover()
      await expect(head).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(detail).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await win.getByTestId('plugins-card').screenshot({
        path: test.info().outputPath(`expanded-detail-hover-${theme}-${width}.png`)
      })
    }
  }
  expect(await readMutations(fixture.mutationLog)).toEqual(mutations)
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
})

test('compact update actions, lock and quiet status work with hover and keyboard in both themes', async () => {
  const testInfo = test.info()
  await win.getByTestId('plugin-toggle-demo-plugin').click()
  await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
    'aria-checked',
    'false'
  )
  await win.getByTestId('plugin-check-demo-plugin').click()
  const versionButton = win.getByTestId('plugin-upgrade-demo-plugin')
  const lockButton = win.getByTestId('plugin-version-lock-demo-plugin')
  await expect(versionButton).toHaveAccessibleName('选择版本 · 3 个较新版本', {
    timeout: E2E_TIMEOUT.operation
  })
  await expect(versionButton).toHaveText('选择版本3')
  await expect(versionButton.locator('.plugin-version-count')).toHaveText('3')
  await win.getByTestId('plugin-check-other-plugin').click()
  const upToDate = win.getByTestId('plugin-uptodate-other-plugin')
  await expect(upToDate).toHaveText('无更新', { timeout: E2E_TIMEOUT.operation })
  await expect(upToDate.locator('svg')).toHaveCount(0)
  await expect(win.getByTestId('plugin-upgrade-other-plugin')).toHaveCount(0)
  await expect(win.getByTestId('plugin-source-state-local-plugin')).toHaveText('本地维护')
  await expect(win.getByTestId('plugin-check-local-plugin')).toHaveCount(0)
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    const dimensions = await win.evaluate(
      (ids) =>
        ids.map((id) => {
          const button = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
          if (!button) throw new Error(`Missing plugin action: ${id}`)
          const box = button.getBoundingClientRect()
          const css = getComputedStyle(button)
          return { width: box.width, height: box.height, font: css.fontSize, padding: css.padding }
        }),
      [
        'plugin-check-demo-plugin',
        'plugin-upgrade-demo-plugin',
        'plugin-version-lock-demo-plugin',
        'plugin-remove-demo-plugin'
      ]
    )
    expect(new Set(dimensions.map((item) => item.height)).size).toBe(1)
    expect(new Set(dimensions.map((item) => item.font)).size).toBe(1)
    expect(dimensions[0]!.padding).toBe(dimensions[1]!.padding)
    expect(dimensions[2]!.width).toBe(dimensions[2]!.height)
    expect(dimensions[3]!.width).toBe(dimensions[2]!.width)
    expect(dimensions[3]!.height).toBe(dimensions[2]!.height)
    expect(dimensions[3]!.padding).toBe(dimensions[2]!.padding)
    expect(dimensions[2]!.width).toBeLessThan(dimensions[0]!.width)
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
    await win.getByTestId('plugin-check-demo-plugin').hover()
    await expect(versionButton).toHaveCSS(
      'background-color',
      theme === 'light' ? 'rgb(237, 246, 255)' : 'rgb(23, 58, 93)'
    )
    await win
      .getByTestId('plugins-card')
      .screenshot({ path: testInfo.outputPath(`plugins-${theme}.png`) })
    await versionButton.hover()
    await expect(versionButton).toHaveCSS(
      'background-color',
      theme === 'light' ? 'rgb(227, 242, 253)' : 'rgb(25, 58, 89)'
    )
    await win
      .getByTestId('plugins-card')
      .screenshot({ path: testInfo.outputPath(`plugins-hover-${theme}.png`) })
  }
  const versionTip = versionButton.locator('..').getByRole('tooltip')
  await versionButton.hover()
  await expect(versionTip).toHaveCSS('opacity', '1')
  await expect(versionTip).toContainText('不会立即安装')
  const versionTipBox = await versionTip.boundingBox()
  expect(versionTipBox).not.toBeNull()
  expect(versionTipBox!.y).toBeGreaterThanOrEqual(0)
  await win.getByTestId('plugin-check-demo-plugin').hover()
  await expect(versionTip).toHaveCSS('opacity', '0')
  await win.getByTestId('plugin-check-demo-plugin').focus()
  await win.keyboard.press('Tab')
  await expect(versionButton).toBeFocused()
  await expect(versionTip).toHaveCSS('opacity', '1')
  await win.keyboard.press('Tab')
  await expect(lockButton).toBeFocused()
  const lockTip = lockButton.locator('..').getByRole('tooltip')
  await expect(lockTip).toHaveCSS('opacity', '1')
  await expect(lockTip).toContainText('Hub 将跳过此插件的检查与更新')
  await expect(lockButton).toHaveAttribute('aria-label', '锁定版本')
  const lockTipBox = await lockTip.boundingBox()
  const viewportWidth = await win.evaluate(() => window.innerWidth)
  expect(lockTipBox).not.toBeNull()
  expect(lockTipBox!.x).toBeGreaterThanOrEqual(0)
  expect(lockTipBox!.x + lockTipBox!.width).toBeLessThanOrEqual(viewportWidth)
  await win
    .getByTestId('plugins-card')
    .screenshot({ path: testInfo.outputPath('lock-tooltip.png') })
  await win.keyboard.press('Tab')
  await win.getByTestId('plugin-remove-demo-plugin').hover()
  await expect(lockTip).toHaveCSS('opacity', '0')
  await lockButton.click()
  await expect(lockButton).toHaveAttribute('aria-pressed', 'true')
  await expect(lockButton).toHaveAccessibleName('解除锁定')
  await win.getByTestId('plugin-remove-demo-plugin').hover()
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    await win
      .getByTestId('plugins-card')
      .screenshot({ path: testInfo.outputPath(`locked-${theme}.png`) })
  }
  await lockButton.click()
  await win.getByTestId('plugin-check-demo-plugin').click()
  await expect(versionButton).toHaveAccessibleName('选择版本 · 3 个较新版本', {
    timeout: E2E_TIMEOUT.operation
  })
  await win.setViewportSize({ width: 900, height: 900 })
  await win.getByTestId('plugin-remove-demo-plugin').hover()
  const narrowRow = await win.getByTestId('plugin-row-demo-plugin').boundingBox()
  const narrowLock = await lockButton.boundingBox()
  expect(narrowRow).not.toBeNull()
  expect(narrowLock).not.toBeNull()
  expect(narrowLock!.x + narrowLock!.width).toBeLessThanOrEqual(narrowRow!.x + narrowRow!.width)
  for (const trigger of [upToDate, versionButton]) {
    await trigger.hover()
    const tip = trigger.locator('..').getByRole('tooltip')
    await expect(tip).toHaveCSS('opacity', '1')
    const tipBox = await tip.boundingBox()
    expect(tipBox).not.toBeNull()
    expect(tipBox!.x).toBeGreaterThanOrEqual(0)
    expect(tipBox!.x + tipBox!.width).toBeLessThanOrEqual(900)
  }
  await win.getByTestId('plugin-remove-demo-plugin').hover()
  await win
    .getByTestId('plugins-card')
    .screenshot({ path: testInfo.outputPath('plugins-narrow.png') })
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
  await expect(win.getByTestId('toast').filter({ hasText: '检查完成' })).toContainText(
    '跳过 2 项（锁定 1、来源不支持 1）',
    { timeout: E2E_TIMEOUT.operation }
  )
  await expect(win.getByTestId('plugins-batch-summary')).toHaveCount(0)
  expect(await viewsFor('demo-plugin')).toBe(baseline)
  await app.close()
  const relaunched = await launchPluginApp(DATA_DIR, ENV)
  app = relaunched.app
  win = relaunched.win
  win.on('pageerror', (error) => rendererErrors.push(error.message))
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

test.describe('offline duush fixture', () => {
  test.use({ wrapperLauncher: 'duush' })

  test('selecting a non-latest version installs it exactly and keeps disabled state', async () => {
    await setFixtureDelay(E2E_TIMEOUT.test, E2E_TIMEOUT.test)
    await win.getByTestId('plugin-toggle-demo-plugin').click()
    await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
      'aria-checked',
      'false'
    )
    await selectVersion('1.1.0')
    await expect(
      win.getByTestId('upgrade-confirm-dialog').locator('.plugin-stop-consent')
    ).toHaveCount(0)
    await win.getByTestId('upgrade-confirm-dialog').screenshot({
      path: test.info().outputPath('upgrade-no-stop-consent.png')
    })
    await win.getByTestId('upgrade-confirm-submit').click()
    const panel = win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
    await expect(panel).toContainText('准备资源与核验', { timeout: 10_000 })
    await setFixtureDelay(E2E_TIMEOUT.test)
    await expect(panel).toContainText('移除旧版本', { timeout: E2E_TIMEOUT.operation })
    await setFixtureDelay(0)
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
    await expect(readFile(join(DATA_DIR, 'wrapper-spawn.json'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })
})

test('preparation cancellation finishes without removing the installed plugin', async () => {
  await setFixtureDelay(0, E2E_TIMEOUT.test)
  await selectVersion('1.1.0')
  await win.getByTestId('upgrade-confirm-submit').click()
  const panel = win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
  await expect(panel.getByTestId('plugin-operation-cancel')).toBeVisible({ timeout: 10_000 })
  await panel.getByTestId('plugin-operation-cancel').click()
  await expect(panel).toContainText('已取消', { timeout: E2E_TIMEOUT.operation })
  expect(await readMutations(fixture.mutationLog)).toEqual([])
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
})

test('background preparation keeps disabled version controls neutral and explains why on hover', async () => {
  await setFixtureDelay(0, E2E_TIMEOUT.test)
  await selectVersion('1.1.0')
  await win.getByTestId('upgrade-confirm-submit').click()
  await win.getByTestId('upgrade-confirm-background').click()
  const version = win.getByTestId('plugin-upgrade-demo-plugin')
  const lock = win.getByTestId('plugin-version-lock-demo-plugin')
  // 版本按钮是插件级语义（已在执行或队列中），锁定按钮是 profile 级忙碌。
  for (const [button, tipText] of [
    [version, '此插件已在执行或队列中'],
    [lock, '此 profile 正在执行插件操作']
  ] as const) {
    await expect(button).toBeDisabled()
    await win.getByTestId('plugins-card').locator('h3').first().hover()
    const usesMutedColor = (): Promise<boolean> =>
      button.evaluate((element) => {
        const css = getComputedStyle(element)
        return css.color === css.getPropertyValue('--muted').trim()
      })
    await expect.poll(usesMutedColor).toBe(true)
    await button.hover()
    const tip = button.locator('..').getByRole('tooltip')
    await expect(tip).toHaveCSS('opacity', '1')
    await expect(tip).toHaveText(tipText)
    await expect.poll(usesMutedColor).toBe(true)
  }
  const panel = win.getByTestId('detail-logbar').getByTestId('plugin-operation-panel')
  await expect(panel).toContainText('demo-plugin@1.1.0 · 准备资源与核验')
  await expect(panel.locator('.num')).toHaveCount(0)
  await expect(win.getByTestId('plugin-list').getByTestId('plugin-operation-panel')).toHaveCount(0)
  const snapshots = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
  expect(snapshots.ok).toBe(true)
  if (!snapshots.ok) throw new Error('Operation snapshots are required for cancellation')
  const operation = snapshots.value.find(
    (item) => item.name === 'demo-plugin' && item.targetVersion === '1.1.0' && item.canCancel
  )
  expect(operation?.phase).toBe('preparing')
  const operationId = operation!.operationId
  await expect(panel).not.toContainText(operationId)
  if (operation!.detail) await expect(panel).toContainText(operation!.detail)
  await win.getByTestId('detail-logbar-more').click()
  const more = win.getByTestId('log-more-body')
  const fullPanel = more.getByTestId('plugin-operation-panel')
  await expect(fullPanel.locator('.num')).toHaveText(operationId)
  await expect(fullPanel.locator('strong')).toHaveText('准备资源与核验')
  await expect(fullPanel.getByTestId('plugin-operation-cancel')).toHaveCount(0)
  await expect(
    win.getByTestId('plugins-card-header').getByTestId('plugin-operation-cancel')
  ).toHaveCount(0)
  // 准备阶段的详情要等预检开始才会写入：轮询先看到相位行，再看到「相位 + 详情」行，
  // 两条都是合法历史。这里校验同一签名的行没有被重复追加（时间戳不同，只比较消息文本）。
  const progressLines = more
    .locator('.detail-logmore__line')
    .filter({ hasText: 'demo-plugin@1.1.0 · 准备资源与核验' })
  await expect
    .poll(async () => {
      const messages = (await progressLines.allInnerTexts()).map((line) =>
        line.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s+/, '')
      )
      if (messages.length === 0) return 'missing'
      return new Set(messages).size === messages.length ? 'unique' : 'duplicated'
    })
    .toBe('unique')
  await win.keyboard.press('Escape')
  await expect(win.getByTestId('log-more')).toBeHidden()
  await win.getByTestId('plugins-card-header').getByTestId('plugin-queue-open').click()
  await win
    .getByTestId('plugin-queue-dialog')
    .getByTestId('plugin-operation-panel')
    .filter({ hasText: operationId })
    .getByTestId('plugin-operation-cancel')
    .click()
  await win.keyboard.press('Escape')
  await expect
    .poll(
      () =>
        win.evaluate(
          async ({ id, operationId }) => {
            const result = await window.dshHub.plugin.operations(id)
            return result.ok
              ? result.value.find((operation) => operation.operationId === operationId)?.phase
              : null
          },
          { id: instanceId, operationId }
        ),
      { timeout: E2E_TIMEOUT.operation }
    )
    .toBe('cancelled')
  await expect(panel).toBeHidden({ timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('plugin-list').getByTestId('plugin-operation-panel')).toHaveCount(0)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
  expect(await readMutations(fixture.mutationLog)).toEqual([])
})

test.describe('failed plugin mutations', () => {
  test.use({ fixtureEnv: { DSH_E2E_PLUGIN_FAIL_VERSION: '1.2.0' } })
  test('failed upgrades and installs retain error feedback without accumulating list history', async () => {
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
    const upgradeDialog = win.getByTestId('upgrade-confirm-dialog')
    await expect(upgradeDialog.getByTestId('plugin-operation-panel')).toContainText('请核对结果')
    await expect(win.locator('.toast.t-err').last()).toContainText('已恢复旧版本')
    const listPanels = win.getByTestId('plugin-list').getByTestId('plugin-operation-panel')
    await expect(listPanels).toHaveCount(0)
    const mutations = await readMutations(fixture.mutationLog)
    expect(mutations.map((item) => item.cmd)).toEqual(['remove', 'add', 'add'])
    expect(mutations.at(-1)?.args[0]).toBe('demo-plugin@1.0.0')
    const profile = JSON.parse(
      await readFile(join(DATA_DIR, 'homes', instanceId, 'profiles', 'web', 'package.json'), 'utf8')
    ) as { dependencies: Record<string, string>; dsh: { profile: { bundles: string[] } } }
    expect(profile.dependencies['demo-plugin']).toBe('1.0.0')
    expect(profile.dsh.profile.bundles).not.toContain('demo-plugin')
    await win.getByTestId('upgrade-confirm-cancel').click()
    await expect(upgradeDialog).toBeHidden()
    await expect(win.getByTestId('plugin-check-demo-plugin')).toBeEnabled()
    await win.getByTestId('plugins-install-btn').click()
    const installDialog = win.getByTestId('install-plugin-dialog')
    await win.getByTestId('install-plugin-input').fill('demo-plugin@1.2.0')
    await win.getByTestId('install-plugin-submit').click()
    await expect(win.getByTestId('install-confirm-version')).toContainText('1.2.0', {
      timeout: E2E_TIMEOUT.operation
    })
    await win.getByTestId('install-confirm-enable-after').uncheck()
    await win.getByTestId('install-plugin-submit').click()
    await expect(win.getByTestId('install-plugin-error')).toContainText('已恢复旧版本', {
      timeout: E2E_TIMEOUT.operation
    })
    await expect(installDialog.getByTestId('plugin-operation-panel')).toContainText('请核对结果')
    await expect(listPanels).toHaveCount(0)
    await win.getByTestId('install-plugin-cancel').click()
    await expect(installDialog).toBeHidden()
    await expect(win.getByTestId('plugins-install-btn')).toBeEnabled()
    await win.reload()
    await openDetail(win)
    await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')
    await expect(listPanels).toHaveCount(0)
    await expect(win.locator('.toast.t-err')).toHaveCount(0)
    await expect(win.getByTestId('detail-logbar-body')).not.toContainText('失败')
    const operations = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
    expect(operations.ok).toBe(true)
    if (!operations.ok) throw new Error('Operation history is required for verification')
    expect(operations.value.filter((operation) => operation.phase === 'error')).toHaveLength(2)
  })
})

async function startFixtureRuntime(
  launcher: 'dush' | 'duush' | null = null
): Promise<{ pid: number; port: number }> {
  const beforeStart = await win.evaluate((id) => window.dshHub.instances.get(id), instanceId)
  expect(beforeStart.ok).toBe(true)
  if (!beforeStart.ok || beforeStart.value?.transport !== 'local')
    throw new Error('Missing isolated local fixture instance')
  expect(beforeStart.value.launcher).toBe(launcher)
  expect(beforeStart.value.runCommand).toBeNull()
  const started = await win.evaluate(
    async (id) =>
      new Promise<{
        status: string
        runtimeSource: string | undefined
        command: string | undefined
        detail: string | undefined
      }>((resolve, reject) => {
        const target = window as unknown as { __hubStatuses: string[] }
        target.__hubStatuses = []
        window.dshHub.onInstanceStatus((event) => {
          if (event.id === id) target.__hubStatuses.push(event.status)
        })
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
            command: event.command,
            detail: event.detail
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
  expect(started.status, started.detail).toBe('running')
  expect(started.runtimeSource).toBe('hub')
  const afterStart = await win.evaluate((id) => window.dshHub.instances.get(id), instanceId)
  expect(afterStart.ok).toBe(true)
  if (!afterStart.ok || afterStart.value?.transport !== 'local')
    throw new Error('Missing started local fixture instance')
  expect(afterStart.value.launcher).toBe(launcher)
  expect(afterStart.value.runCommand).toBe(started.command)
  const events = await runtimeEvents()
  expect(events).toHaveLength(1)
  const running = events[0]!
  expect(running.event).toBe('running')
  expect(typeof running.pid).toBe('number')
  expect(typeof running.port).toBe('number')
  return { pid: running.pid!, port: running.port! }
}

async function runtimeEvents(): Promise<{ event: string; pid?: number; port?: number }[]> {
  return (await readFile(join(DATA_DIR, 'plugin-runtime.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

async function assertRuntimeUnchanged(before: { pid: number; port: number }): Promise<void> {
  expect(await runtimeEvents()).toEqual([{ event: 'running', ...before }])
  const statuses = await win.evaluate(
    () => (window as unknown as { __hubStatuses: string[] }).__hubStatuses
  )
  expect(statuses.at(-1)).toBe('running')
  expect(statuses.slice(statuses.indexOf('running'))).toEqual(['running'])
  const reachable = await app.evaluate(async (_electron, { pid, port }) => {
    try {
      process.kill(pid, 0)
      const response = await fetch(`http://127.0.0.1:${port}/`)
      return response.status === 200 && (await response.text()).includes('Isolated fake dsh')
    } catch {
      return false
    }
  }, before)
  expect(reachable).toBe(true)
  const evidencePath = test.info().outputPath('runtime-continuity.json')
  await writeFile(
    evidencePath,
    JSON.stringify({ before, events: await runtimeEvents(), statuses, reachable }, null, 2),
    'utf8'
  )
  await test
    .info()
    .attach('runtime-continuity', { path: evidencePath, contentType: 'application/json' })
}

async function liveRpcCalls(): Promise<
  { method: string; args: Record<string, unknown>; result: unknown }[]
> {
  return (await readFile(join(DATA_DIR, 'plugin-live-rpc.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

async function saveLiveRpcEvidence(calls: Awaited<ReturnType<typeof liveRpcCalls>>): Promise<void> {
  const evidencePath = test.info().outputPath('official-live-rpc.json')
  await writeFile(evidencePath, JSON.stringify(calls, null, 2), 'utf8')
  await test
    .info()
    .attach('official-live-rpc', { path: evidencePath, contentType: 'application/json' })
}

for (const launcher of [null, 'dush', 'duush'] as const) {
  test.describe(`running ${launcher ?? 'managed'} fixture`, () => {
    test.use({ wrapperLauncher: launcher })
    test(`running ${launcher ?? 'managed'} instance updates through official RPC without stop consent and keeps PID, port and status`, async () => {
      await win.getByTestId('plugin-toggle-demo-plugin').click()
      await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
        'aria-checked',
        'false'
      )
      const before = await startFixtureRuntime(launcher)
      if (launcher !== null) {
        const spawned = JSON.parse(
          await readFile(join(DATA_DIR, 'wrapper-spawn.json'), 'utf8')
        ) as {
          entry: string
          home: string
          args: string[]
        }
        expect(spawned.entry).toBe(join(fixture.entryDir, 'bin.js'))
        expect(spawned.home).toBe(join(DATA_DIR, 'homes', instanceId))
        expect(spawned.args).toContain('--profile')
        expect(spawned.args).toContain('web')
      }
      await selectVersion('1.1.0')
      await setFixtureDelay(E2E_TIMEOUT.test)
      await win.getByTestId('upgrade-confirm-submit').click()
      const panel = win.getByTestId('upgrade-confirm-dialog').getByTestId('plugin-operation-panel')
      await expect(panel.locator('strong')).toHaveText('安装精确版本', {
        timeout: E2E_TIMEOUT.operation
      })
      await expect(panel).not.toContainText('运行中的 dsh')
      await expect(panel.locator('strong')).not.toHaveText('停止实例')
      await setFixtureDelay(0)
      await expect(win.getByTestId('upgrade-confirm-dialog')).toBeHidden({
        timeout: E2E_TIMEOUT.operation
      })
      await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.1.0')
      await expect(win.getByTestId('plugin-toggle-demo-plugin')).toHaveAttribute(
        'aria-checked',
        'false'
      )
      await expect(win.getByTestId('plugin-restart-prompt')).toHaveCount(0)
      await assertRuntimeUnchanged(before)
      const calls = await liveRpcCalls()
      expect(calls.map((call) => call.method)).toEqual([
        'listBundles',
        'updateBundle',
        'listBundles'
      ])
      const update = calls.find((call) => call.method === 'updateBundle')!
      expect(update.args).toMatchObject({
        name: 'demo-plugin',
        version: '1.1.0',
        options: { registry: 'https://registry.npmmirror.com', requestId: expect.any(String) }
      })
      expect(update.result).toMatchObject({
        from: '1.0.0',
        to: '1.1.0',
        step: 'install',
        result: { application: 'applied', enabled: false }
      })
      await saveLiveRpcEvidence(calls)
      await win
        .getByTestId('plugins-card')
        .screenshot({ path: test.info().outputPath('running-update-applied.png') })
      expect((await readMutations(fixture.mutationLog)).map((mutation) => mutation.cmd)).toEqual([
        'remove',
        'add'
      ])
      const managed = await readFile(join(DATA_DIR, 'plugin-managed.jsonl'), 'utf8')
      expect(managed).not.toMatch(/"command":"(?:add|remove)"/)
    })
  })
}

for (const application of ['applied', 'restart-required'] as const) {
  test.describe(`running installation ${application}`, () => {
    test.use({ fixtureEnv: { DSH_E2E_PLUGIN_LIVE_APPLICATION: application } })
    test(`running new installation needs no stop consent and ${application} never stops the instance`, async () => {
      const before = await startFixtureRuntime()
      await win.getByTestId('plugins-install-btn').click()
      const dialog = win.getByTestId('install-plugin-dialog')
      await win.getByTestId('install-plugin-input').fill('new-plugin')
      await win.getByTestId('install-plugin-submit').click()
      await expect(win.getByTestId('install-confirm-version')).toContainText('1.1.0', {
        timeout: E2E_TIMEOUT.operation
      })
      await expect(win.getByTestId('install-confirm-stop-consent')).toHaveCount(0)
      await expect(win.getByTestId('install-confirm-enable-after')).toBeChecked()
      await expect(win.getByTestId('install-plugin-submit')).toBeEnabled()
      await dialog.screenshot({
        path: test.info().outputPath(`running-install-options-${application}.png`)
      })
      await win.getByTestId('install-plugin-submit').click()
      await expect(dialog).toBeHidden({ timeout: E2E_TIMEOUT.operation })
      await expect(win.getByTestId('plugin-row-new-plugin')).toContainText('1.1.0', {
        timeout: E2E_TIMEOUT.operation
      })
      await expect(win.getByTestId('plugin-toggle-new-plugin')).toHaveAttribute(
        'aria-checked',
        'true'
      )
      const restart = win.getByTestId('plugin-restart-prompt')
      if (application === 'restart-required') {
        await expect(restart).toBeVisible()
        await expect(restart).toContainText('重启')
        await restart.screenshot({
          path: test.info().outputPath('running-install-restart-hint.png')
        })
      } else await expect(restart).toHaveCount(0)
      await assertRuntimeUnchanged(before)
      const calls = await liveRpcCalls()
      expect(calls.map((call) => call.method)).toEqual([
        'listBundles',
        'installBundle',
        'listBundles'
      ])
      const install = calls.find((call) => call.method === 'installBundle')!
      expect(install.args).toMatchObject({
        spec: 'new-plugin@1.1.0',
        options: {
          enabled: true,
          saveExact: true,
          expected: { name: 'new-plugin', version: '1.1.0' },
          registry: 'https://registry.npmmirror.com',
          requestId: expect.any(String)
        }
      })
      expect(install.result).toMatchObject({
        changed: true,
        application,
        stage: 'install',
        target: 'new-plugin@1.1.0'
      })
      await saveLiveRpcEvidence(calls)
      const managed = await readFile(join(DATA_DIR, 'plugin-managed.jsonl'), 'utf8')
      expect(managed).not.toMatch(/"command":"(?:add|remove)"/)
    })
  })
}
