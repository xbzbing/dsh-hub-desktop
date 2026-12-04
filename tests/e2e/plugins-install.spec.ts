import { rm, writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { e2eDataDir } from './data-dir'
import {
  INSTALLED_VERSION,
  LATEST_VERSION,
  launchPluginApp,
  openDetail,
  openUpgradeConfirmation,
  readMutations,
  seedInstance,
  seedPluginFixture,
  type PluginFixture
} from './plugins-fixture'
import { openSelect } from './select'
import { E2E_TIMEOUT } from './timeouts'

/**
 * 插件安装：两步确认（解析出最大稳定版、确认后才下发 add）、安装源默认档跟随应用镜像设置。
 *
 * 假官方 operations 会更新隔离 profile，断言实际精确版本与安全替换步骤。
 */
const DATA_DIR = e2eDataDir('e2e-plugins-install')

let app: ElectronApplication
let win: Page
let fixture: PluginFixture

test.beforeAll(async () => {
  fixture = await seedPluginFixture(DATA_DIR)
  const launched = await launchPluginApp(DATA_DIR, { DSH_E2E_PLUGIN_SECOND: '1' })
  app = launched.app
  win = launched.win
  await seedInstance(win, DATA_DIR)
})

test.afterAll(async () => {
  await app.close()
  await rm(DATA_DIR, { recursive: true, force: true })
})

test('安装两步：确定解析出版本、确认后才下发带 --registry 的 name@版本', async () => {
  await openDetail(win)
  const before = (await readMutations(fixture.mutationLog)).length

  await win.getByTestId('plugins-install-btn').click()
  const dialog = win.getByTestId('install-plugin-dialog')
  await expect(dialog).toBeVisible()
  // 空闲态只有空闲文案可被读屏读到，忙碌态占位必须 aria-hidden。
  const submitCells = win.getByTestId('install-plugin-submit').locator('.btn-swap-cell')
  await expect(submitCells.nth(0)).toHaveAttribute('aria-hidden', 'false')
  await expect(submitCells.nth(1)).toHaveAttribute('aria-hidden', 'true')
  // 第一步：安装源两档（默认国内镜像）+ 常驻安全提醒。
  await expect(win.getByTestId('install-plugin-source')).toHaveAttribute('data-value', 'npmmirror')
  const sourceMenu = await openSelect(win, 'install-plugin-source')
  await expect(sourceMenu).toContainText('npmjs')
  await win.keyboard.press('Escape')
  await expect(sourceMenu).toHaveCount(0)
  await expect(dialog).toContainText('来源不明的插件可能损坏 DSH')

  await win.getByTestId('install-plugin-input').fill('demo-plugin')
  await win.getByTestId('install-plugin-submit').click()

  // 第二步：解析出的版本是最大稳定版（假 registry 的 dist-tag 滞后、versions 乱序）。
  const versionRow = win.getByTestId('install-confirm-version')
  await expect(versionRow).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(versionRow).toContainText(LATEST_VERSION)
  // 版本演进：左旧右新 —— 已装 1.0.0 在左、目标徽标在右，箭头本身说明替换。
  await expect(versionRow).toContainText(INSTALLED_VERSION)
  await expect(versionRow).toContainText('→')
  await expect(win.getByTestId('install-confirm-downloads')).toBeVisible()
  // 插件名在版本行之上：先看清对象再读版本。
  await expect(win.getByTestId('install-confirm-name')).toHaveText('demo-plugin')
  await expect(win.getByTestId('install-plugin-submit')).toContainText(LATEST_VERSION)
  await expect(win.getByTestId('install-confirm-stop-consent')).toHaveCount(0)
  await expect(dialog.locator('.plugin-stop-consent')).toHaveCount(0)
  const enableAfter = win.getByTestId('install-confirm-enable-after')
  await expect(enableAfter).toBeChecked()
  await expect(enableAfter).toHaveAccessibleName('安装后启用')
  await expect(win.getByTestId('install-plugin-submit')).toBeEnabled()
  await expect(dialog.locator('.modal-foot')).toContainText('确认版本与安装选项后，点击安装')
  await expect(dialog.locator('.modal-foot')).not.toContainText('输入变更后需重新确定')
  const checkboxFonts = await dialog
    .locator('label.check')
    .evaluateAll((labels) => labels.map((label) => getComputedStyle(label).fontSize))
  expect(new Set(checkboxFonts).size).toBe(1)
  await enableAfter.scrollIntoViewIfNeeded()
  await enableAfter.focus()
  await win.keyboard.press('End')
  let optionGeometry: Record<string, unknown> = {}
  try {
    await expect
      .poll(async () => {
        const optionBox = await enableAfter.locator('..').boundingBox()
        const bodyBox = await dialog.locator('.modal-body').boundingBox()
        const fade = await dialog
          .locator('.modal-foot')
          .evaluate((element) => Number.parseFloat(getComputedStyle(element, '::before').height))
        const paddingBottom = await dialog
          .locator('.modal-body')
          .evaluate((element) => getComputedStyle(element).paddingBottom)
        optionGeometry = {
          optionBottom: optionBox && optionBox.y + optionBox.height,
          bodyBottom: bodyBox && bodyBox.y + bodyBox.height,
          fadeHeight: fade,
          paddingBottom
        }
        return Boolean(
          optionBox &&
          bodyBox &&
          optionBox.y + optionBox.height <= bodyBox.y + bodyBox.height - fade
        )
      })
      .toBe(true)
  } finally {
    const geometryPath = test.info().outputPath('install-option-fade-geometry.json')
    await writeFile(geometryPath, JSON.stringify(optionGeometry, null, 2), 'utf8')
    await test.info().attach('install-option-fade-geometry', {
      path: geometryPath,
      contentType: 'application/json'
    })
  }
  await dialog.screenshot({ path: test.info().outputPath('install-options-no-stop-consent.png') })

  // 未点安装前不得有任何 add。
  expect((await readMutations(fixture.mutationLog)).length).toBe(before)

  // 对话框比默认（452px）宽一档：版本事实与更新内容一屏能读下。
  expect((await dialog.boundingBox())?.width ?? 0).toBeGreaterThan(500)

  // 「安装后启用」的后果说明默认不显示，hover 问号才展开；气泡贴在正文底部向上展开，
  // 且整体落在正文与对话框之内（正文是滚动容器、对话框 overflow:hidden，越界即被裁掉）。
  const tip = dialog.locator('.info-tip-above')
  const bubble = tip.locator('.info-tip-bubble')
  await expect(bubble).toHaveText('取消则只安装，插件落在「已禁用」状态')
  await expect.poll(() => bubble.evaluate((element) => getComputedStyle(element).opacity)).toBe('0')
  await tip.locator('.info-tip-btn').hover()
  await expect.poll(() => bubble.evaluate((element) => getComputedStyle(element).opacity)).toBe('1')
  const bubbleBox = await bubble.boundingBox()
  const bodyBox = await dialog.locator('.modal-body').boundingBox()
  const dialogBox = await dialog.boundingBox()
  expect(bubbleBox).not.toBeNull()
  expect(bodyBox).not.toBeNull()
  expect(dialogBox).not.toBeNull()
  const bubbleRect = bubbleBox ?? { x: 0, y: 0, width: 0, height: 0 }
  const bodyRect = bodyBox ?? { x: 0, y: 0, width: 0, height: 0 }
  const dialogRect = dialogBox ?? { x: 0, y: 0, width: 0, height: 0 }
  expect(Math.floor(bubbleRect.y)).toBeGreaterThanOrEqual(Math.ceil(bodyRect.y))
  expect(Math.ceil(bubbleRect.y + bubbleRect.height)).toBeLessThanOrEqual(
    Math.floor(bodyRect.y + bodyRect.height)
  )
  expect(Math.floor(bubbleRect.x)).toBeGreaterThanOrEqual(Math.ceil(dialogRect.x))
  expect(Math.ceil(bubbleRect.x + bubbleRect.width)).toBeLessThanOrEqual(
    Math.floor(dialogRect.x + dialogRect.width)
  )
  // 问号在勾选框之外：点它只读说明，不会把「安装后启用」点掉。
  await tip.locator('.info-tip-btn').click()
  await expect(win.getByTestId('install-confirm-enable-after')).toBeChecked()
  // 鼠标移开即收起，不在确认区残留气泡。
  await win.getByTestId('install-confirm-enable-after').hover()
  await expect.poll(() => bubble.evaluate((element) => getComputedStyle(element).opacity)).toBe('0')

  await win.getByTestId('install-plugin-submit').click()
  await expect(dialog).toBeHidden({ timeout: 60_000 })
  const mutations = await readMutations(fixture.mutationLog)
  expect(mutations.length).toBe(before + 2)
  expect(mutations.at(-2)?.cmd).toBe('remove')
  const add = mutations.at(-1)
  expect(add?.cmd).toBe('add')
  // 安装规格是解析出的具体版本，且与解析同源。
  expect(add?.args[0]).toBe(`demo-plugin@${LATEST_VERSION}`)
  expect(add?.args).toContain('--registry')
  expect(add?.args).toContain('https://registry.npmmirror.com')
  expect(add?.args).toContain('--save-exact')

  // 输入变更作废确认区：重新打开后改内容应回到第一步。
  await win.getByTestId('plugins-install-btn').click()
  await expect(dialog).toBeVisible()
  await win.getByTestId('install-plugin-input').fill(`demo-plugin@${LATEST_VERSION}`)
  await win.getByTestId('install-plugin-submit').click()
  await expect(versionRow).toContainText('重装', { timeout: 20_000 })
  // 同版本不走演进行：单徽标 + 重装说明，没有箭头。
  await expect(versionRow).not.toContainText('→')
  await win.getByTestId('install-plugin-input').fill('demo-plugin@1.0.10')
  await expect(win.getByTestId('install-confirm-version')).toHaveCount(0)
  await expect(dialog.locator('.modal-foot')).toContainText('输入变更后需重新确定')
  await win.getByTestId('install-plugin-cancel').click()
  await expect(dialog).toBeHidden()
})

test('安装源默认档跟随应用镜像设置：设为 npmjs 后对话框默认 npmjs', async () => {
  // 应用级镜像设置为 npmjs（编辑实例对话框写的就是它），刷新让设置水合进渲染层。
  const saved = await win.evaluate(() =>
    window.dshHub.settings.update({ npmRegistry: 'https://registry.npmjs.org' })
  )
  expect(saved.ok).toBe(true)
  await win.reload()
  await expect(win.getByTestId('view-home').or(win.getByTestId('view-detail'))).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await openDetail(win)

  // 安装第一步的默认档 = npmjs。
  await win.getByTestId('plugins-install-btn').click()
  await expect(win.getByTestId('install-plugin-dialog')).toBeVisible()
  await expect(win.getByTestId('install-plugin-source')).toHaveAttribute('data-value', 'npmjs')
  await win.getByTestId('install-plugin-cancel').click()
  await expect(win.getByTestId('install-plugin-dialog')).toBeHidden()

  // 升级确认的默认档 = npmjs（与 check 同口径），且解析出的徽标同档。
  const upgrade = win.getByTestId('plugin-upgrade-other-plugin')
  if (!(await upgrade.isVisible())) {
    await win.getByTestId('plugin-check-other-plugin').click()
  }
  await expect(upgrade).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await openUpgradeConfirmation(win, 'other-plugin')
  const dialog = win.getByTestId('upgrade-confirm-dialog')
  await expect(dialog).toBeVisible()
  await expect(win.getByTestId('install-confirm-version')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await expect(dialog.locator('.section-summary')).toContainText('npmjs')
  await win.getByTestId('upgrade-confirm-cancel').click()
  await expect(dialog).toBeHidden()

  // 收尾：恢复默认镜像并刷新，避免影响其它用例。
  const restored = await win.evaluate(() => window.dshHub.settings.update({ npmRegistry: '' }))
  expect(restored.ok).toBe(true)
  await win.reload()
  await expect(win.getByTestId('view-home').or(win.getByTestId('view-detail'))).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
})
