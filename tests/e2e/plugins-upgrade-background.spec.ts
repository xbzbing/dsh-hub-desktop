import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { e2eDataDir } from './data-dir'
import {
  LATEST_VERSION,
  launchPluginApp,
  openDetail,
  openUpgradeConfirmation,
  readMutations,
  seedInstance,
  seedPluginFixture,
  type PluginFixture
} from './plugins-fixture'
import { E2E_TIMEOUT } from './timeouts'

/**
 * 升级进行中的交互：开始后不可取消、可放到后台；放到后台只作用当前插件。
 *
 * 隔离控制文件保持所需的准备或移除阶段，完成交互断言后立即放行。
 */
const DATA_DIR = e2eDataDir('e2e-plugins-upgrade-background')

let app: ElectronApplication
let win: Page
let fixture: PluginFixture
let instanceId: string
const rendererErrors: string[] = []

test.beforeEach(() => {
  rendererErrors.length = 0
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

/** 每个场景只启动一次应用，隔离数据在启动前准备。 */
async function launchScenario(extraEnv: NodeJS.ProcessEnv = {}): Promise<void> {
  fixture = await seedPluginFixture(DATA_DIR)
  const launched = await launchPluginApp(DATA_DIR, {
    DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '0',
    DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0',
    ...extraEnv
  })
  app = launched.app
  win = launched.win
  win.on('pageerror', (error) => rendererErrors.push(error.message))
  instanceId = await seedInstance(win, DATA_DIR)
  await openDetail(win)
}

/** 先观察真实操作阶段，再清零控制文件放行；退出前同样释放未完成的假命令。 */
async function setFixtureDelay(mutation: number, prepare = 0): Promise<void> {
  await writeFile(
    join(DATA_DIR, 'plugin-delay.json'),
    JSON.stringify({ mutation, prepare }),
    'utf8'
  )
}

test('升级开始后不可取消：只能放到后台，切走再回来仍显示升级中', async () => {
  await launchScenario()
  await setFixtureDelay(E2E_TIMEOUT.test)

  const upgrade = win.getByTestId('plugin-upgrade-demo-plugin')
  if (!(await upgrade.isVisible())) {
    await win.getByTestId('plugin-check-demo-plugin').click()
  }
  await expect(upgrade).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  const before = (await readMutations(fixture.mutationLog)).length

  await openUpgradeConfirmation(win)
  const dialog = win.getByTestId('upgrade-confirm-dialog')
  await expect(dialog).toBeVisible()
  await win.getByTestId('upgrade-confirm-submit').click()
  await expect(dialog.getByTestId('plugin-operation-panel').locator('strong')).toHaveText(
    '移除旧版本',
    { timeout: E2E_TIMEOUT.operation }
  )

  // 开始后不可取消：取消按钮收起、右上角关闭按钮隐藏，Escape 也关不掉。
  await expect(win.getByTestId('upgrade-confirm-cancel')).toHaveCount(0)
  await expect(dialog.locator('.x-btn')).toHaveCount(0)
  await expect(dialog.locator('.modal-body').getByTestId('plugin-operation-panel')).toHaveCount(0)
  await expect(
    dialog.locator('.modal-foot-copy').getByTestId('plugin-operation-panel')
  ).toBeVisible()
  const background = win.getByTestId('upgrade-confirm-background')
  await expect(background).toBeVisible()
  await win.keyboard.press('Escape')
  await expect(dialog).toBeVisible()

  // 放到后台：确认框收起，升级继续；行内保持「升级中…」，本行改 profile 的操作被锁。
  await background.click()
  await expect(dialog).toBeHidden()
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toBeDisabled()
  const logPanel = win.getByTestId('detail-logbar').getByTestId('plugin-operation-panel')
  await expect(logPanel).toContainText(`demo-plugin@${LATEST_VERSION}`)
  await expect(logPanel.locator('.num')).toHaveCount(0)
  await expect(win.getByTestId('plugins-card').getByTestId('plugin-operation-panel')).toHaveCount(0)
  await expect(win.getByTestId('plugin-remove-demo-plugin')).toBeDisabled()

  // 回总览再进详情：插件卡重新挂载后仍按登记表认出这行在升级。
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('view-home')).toBeVisible()
  await openDetail(win)
  await expect(win.getByTestId('plugin-row-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await expect(logPanel).toContainText(`demo-plugin@${LATEST_VERSION}`)
  await expect(win.getByTestId('plugins-card').getByTestId('plugin-operation-panel')).toHaveCount(0)
  await expect(win.getByTestId('plugin-remove-demo-plugin')).toBeDisabled()

  // 后台升级按 remove → add 完成；列表刷新后升级标记消失，信息栏留有升级记录。
  await setFixtureDelay(0)
  await expect
    .poll(async () => (await readMutations(fixture.mutationLog)).length, {
      timeout: E2E_TIMEOUT.operation
    })
    .toBe(before + 2)
  const mutations = await readMutations(fixture.mutationLog)
  expect(mutations.at(-2)?.cmd).toBe('remove')
  expect(mutations.at(-1)?.cmd).toBe('add')
  expect(mutations.at(-1)?.args[0]).toBe(`demo-plugin@${LATEST_VERSION}`)
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toHaveCount(0, { timeout: 15_000 })
  await win.getByTestId('detail-logbar-more').click()
  await expect(win.getByTestId('log-more-body')).toContainText(`已升级到 ${LATEST_VERSION}`)
  await win.keyboard.press('Escape')
  await expect(win.getByTestId('log-more')).toBeHidden()
})

test('同 profile 后台升级期间另一插件只能排队，完成后可独立打开确认框', async () => {
  await launchScenario({ DSH_E2E_PLUGIN_SECOND: '1' })
  await setFixtureDelay(E2E_TIMEOUT.test)

  for (const name of ['demo-plugin', 'other-plugin']) {
    await expect(win.getByTestId(`plugin-row-${name}`)).toBeVisible({
      timeout: E2E_TIMEOUT.operation
    })
    const upgrade = win.getByTestId(`plugin-upgrade-${name}`)
    if (!(await upgrade.isVisible())) {
      await win.getByTestId(`plugin-check-${name}`).click()
    }
    await expect(upgrade).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  }
  const before = (await readMutations(fixture.mutationLog)).length

  // demo-plugin 进入不可取消的移除阶段后放到后台，第二个目标只允许打开排队确认。
  await openUpgradeConfirmation(win)
  const dialog = win.getByTestId('upgrade-confirm-dialog')
  await expect(dialog).toBeVisible()
  await win.getByTestId('upgrade-confirm-submit').click()
  await expect(dialog.getByTestId('plugin-operation-panel').locator('strong')).toHaveText(
    '移除旧版本',
    { timeout: E2E_TIMEOUT.operation }
  )
  await win.getByTestId('upgrade-confirm-background').click()
  await expect(dialog).toBeHidden()

  // 同一 profile 的写入仍然互斥：忙碌时不能新开安装，另一个插件只能进入排队确认。
  await expect(win.getByTestId('plugins-install-btn')).toBeDisabled()
  const queued = win.getByTestId('plugin-upgrade-other-plugin')
  await expect(queued).toBeEnabled()
  await expect(queued).toHaveAttribute('aria-label', '排队升级')
  await queued.click()
  const versions = win.getByTestId('plugin-version-dialog')
  await expect(versions).toBeVisible()
  await versions.locator('input[type="radio"][value="1.1.0"]').check()
  await win.getByTestId('plugin-version-continue').click()
  const queueDialog = win.getByTestId('queue-upgrade-confirm-dialog')
  await expect(queueDialog).toBeVisible()
  await expect(win.getByTestId('queue-upgrade-baseline')).toContainText('已检查快照', {
    timeout: E2E_TIMEOUT.operation
  })
  // 只打开排队确认不会下发任何变更。
  expect((await readMutations(fixture.mutationLog)).length).toBe(before)
  await win.getByTestId('queue-upgrade-close').click()
  await expect(queueDialog).toBeHidden()
  expect((await readMutations(fixture.mutationLog)).length).toBe(before)

  // 等 demo-plugin 的后台升级跑完（变更日志凑满 remove + add），再留出收尾窗口：
  // 收尾不得作用到此刻打开的确认框上（修复前会把它关掉，表现为「点谁的升级都被放到后台」）。
  await setFixtureDelay(0)
  await expect
    .poll(async () => (await readMutations(fixture.mutationLog)).length, {
      timeout: E2E_TIMEOUT.operation
    })
    .toBe(before + 2)
  // 变更日志先于操作收尾：等 demo-plugin 真正结束，否则此时点开仍是排队确认。
  await expect
    .poll(
      async () =>
        win.evaluate(async (id) => {
          const result = await window.dshHub.plugin.operations(id)
          return result.ok
            ? (result.value.find((row) => row.name === 'demo-plugin' && row.phase === 'done')
                ?.operationId ?? null)
            : null
        }, instanceId),
      { timeout: E2E_TIMEOUT.operation }
    )
    .not.toBeNull()
  await openUpgradeConfirmation(win, 'other-plugin')
  await expect(dialog).toBeVisible()
  await expect(win.getByTestId('install-confirm-name')).toHaveText('other-plugin')

  // 收起确认框：没有为第二个插件下发任何变更。
  await win.getByTestId('upgrade-confirm-cancel').click()
  await expect(dialog).toBeHidden()
  expect((await readMutations(fixture.mutationLog)).length).toBe(before + 2)
})

/** 只读取真实布局；正文滚动不能把固定页脚或操作按钮挤出可视区。 */
async function modalGeometry() {
  return win.getByTestId('upgrade-confirm-dialog').evaluate((dialog) => {
    const body = dialog.querySelector<HTMLElement>('.modal-body')!
    const footer = dialog.querySelector<HTMLElement>('.modal-foot')!
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect()
      return { x: box.x, y: box.y, width: box.width, height: box.height }
    }
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      modal: rect(dialog),
      body: rect(body),
      bodyScrollHeight: body.scrollHeight,
      bodyClientHeight: body.clientHeight,
      footer: rect(footer),
      footerText: footer.innerText,
      background: getComputedStyle(dialog).backgroundColor,
      buttons: Array.from(footer.querySelectorAll<HTMLButtonElement>('button')).map((button) => ({
        id: button.dataset.testid!,
        disabled: button.disabled,
        ...rect(button)
      }))
    }
  })
}

/** 用键盘走完整 Tab 环，再验证首尾双向圈闭，不向背景页面泄漏焦点。 */
async function assertModalFocusTrap(): Promise<void> {
  const dialog = win.getByTestId('upgrade-confirm-dialog')
  const buttons = dialog.locator('button:visible:not(:disabled)')
  const count = await buttons.count()
  expect(count).toBeGreaterThan(1)
  await buttons.last().focus()
  await win.keyboard.press('Tab')
  await expect(buttons.first()).toBeFocused()
  await win.keyboard.press('Shift+Tab')
  await expect(buttons.last()).toBeFocused()
  for (let index = 0; index <= count; index += 1) {
    await win.keyboard.press('Tab')
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  }
}

async function assertModalReachable(
  expectedButtons = 2
): Promise<Awaited<ReturnType<typeof modalGeometry>>> {
  const geometry = await modalGeometry()
  const { modal, footer, viewport } = geometry
  expect(modal.x).toBeGreaterThanOrEqual(0)
  expect(modal.y).toBeGreaterThanOrEqual(0)
  expect(modal.x + modal.width).toBeLessThanOrEqual(viewport.width)
  expect(modal.y + modal.height).toBeLessThanOrEqual(viewport.height)
  expect(modal.height).toBeLessThan(viewport.height - 16)
  expect(footer.y + footer.height).toBeLessThanOrEqual(modal.y + modal.height)
  for (const button of geometry.buttons) {
    expect(button.x).toBeGreaterThanOrEqual(modal.x)
    expect(button.x + button.width).toBeLessThanOrEqual(modal.x + modal.width)
    expect(button.y).toBeGreaterThanOrEqual(footer.y)
    expect(button.y + button.height).toBeLessThanOrEqual(footer.y + footer.height)
    if (!button.disabled) {
      await win.getByTestId('upgrade-confirm-dialog').getByTestId(button.id).click({ trial: true })
    }
  }
  expect(geometry.buttons).toHaveLength(expectedButtons)
  const centers = geometry.buttons.map((button) => button.y + button.height / 2)
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1)
  const tops = geometry.buttons.map((button) => button.y)
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1)
  await assertModalFocusTrap()
  return geometry
}

test('升级 modal 双主题自动展开说明且页脚可达，手动收起保持紧凑并严格对齐三个准备按钮', async () => {
  await launchScenario()
  await setFixtureDelay(0, E2E_TIMEOUT.test)
  await win.getByTestId('plugin-check-demo-plugin').click()
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await openUpgradeConfirmation(win)
  const dialog = win.getByTestId('upgrade-confirm-dialog')
  const submit = win.getByTestId('upgrade-confirm-submit')
  const notesToggle = win.getByTestId('install-confirm-notes-toggle')
  const notes = win.getByTestId('install-confirm-notes')
  await expect(submit).toBeEnabled({ timeout: E2E_TIMEOUT.operation })
  await expect(notesToggle).toHaveAttribute('aria-expanded', 'true', {
    timeout: E2E_TIMEOUT.operation
  })
  await expect(notes.locator('h1')).toHaveText('Fixture release')
  await expect(win.getByTestId('plugin-security-panel')).toHaveAttribute('data-verdict', 'pass')
  await expect(win.getByTestId('plugin-security-toggle')).toHaveAttribute('aria-expanded', 'false')

  const sizes = [
    { width: 900, height: 600 },
    { width: 1100, height: 720 }
  ]
  const evidence: {
    theme: string
    width: number
    height: number
    expanded: Awaited<ReturnType<typeof modalGeometry>>
    idle: Awaited<ReturnType<typeof modalGeometry>>
    preparing?: Awaited<ReturnType<typeof modalGeometry>>
  }[] = []
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    await expect(win.locator('html')).toHaveAttribute('data-theme', theme)
    for (const size of sizes) {
      await win.setViewportSize(size)
      await expect(notesToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(notes).toBeVisible()
      const expanded = await assertModalReachable()
      await notes.scrollIntoViewIfNeeded()
      await expect(notes.locator('h1')).toBeInViewport()
      expect((await modalGeometry()).footer).toEqual(expanded.footer)
      await win.screenshot({
        path: test
          .info()
          .outputPath(`upgrade-notes-open-${theme}-${size.width}x${size.height}.png`),
        animations: 'disabled'
      })
      await notesToggle.click()
      await expect(notesToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(notes).toBeHidden()
      const idle = await assertModalReachable()
      expect(idle.modal.height).toBeLessThanOrEqual(480)
      evidence.push({ theme, ...size, expanded, idle })
      await win.screenshot({
        path: test.info().outputPath(`upgrade-idle-${theme}-${size.width}x${size.height}.png`),
        animations: 'disabled'
      })
      await notesToggle.click()
      await expect(notesToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(notes).toBeVisible()
    }
  }
  expect(evidence.find((item) => item.theme === 'light')!.idle.background).not.toBe(
    evidence.find((item) => item.theme === 'dark')!.idle.background
  )

  await notesToggle.click()
  await expect(notes).toBeHidden()
  await submit.click()
  const panel = dialog.locator('.modal-foot-copy').getByTestId('plugin-operation-panel')
  const cancelPreparation = panel.getByTestId('plugin-operation-cancel')
  await expect(panel.locator('strong')).toHaveText('准备资源与核验')
  await expect(cancelPreparation).toBeEnabled()
  await expect(dialog.locator('.modal-body').getByTestId('plugin-operation-panel')).toHaveCount(0)
  await expect(panel).not.toContainText('demo-plugin')
  await expect(panel).not.toContainText(LATEST_VERSION)
  await expect(panel.locator('.num')).toHaveCount(0)
  await expect(panel).not.toContainText(/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/i)
  for (const item of evidence) {
    await win.emulateMedia({ colorScheme: item.theme as 'light' | 'dark' })
    await expect(win.locator('html')).toHaveAttribute('data-theme', item.theme)
    await win.setViewportSize({ width: item.width, height: item.height })
    await expect(panel.locator('strong')).toHaveText('准备资源与核验')
    item.preparing = await assertModalReachable(3)
    expect(item.preparing.buttons.map((button) => button.id).sort()).toEqual([
      'plugin-operation-cancel',
      'upgrade-confirm-background',
      'upgrade-confirm-submit'
    ])
    expect(item.preparing.bodyScrollHeight).toBe(item.idle.bodyScrollHeight)
    expect(item.preparing.modal.height).toBeLessThanOrEqual(item.idle.modal.height + 8)
    expect(item.preparing.footerText.length).toBeLessThan(120)
    await win.screenshot({
      path: test
        .info()
        .outputPath(`upgrade-preparing-${item.theme}-${item.width}x${item.height}.png`),
      animations: 'disabled'
    })
  }
  await notesToggle.click()
  await expect(notes).toBeVisible()
  const preparingExpanded = await assertModalReachable(3)
  await notes.scrollIntoViewIfNeeded()
  await expect(notes.locator('h1')).toBeInViewport()
  expect((await modalGeometry()).footer).toEqual(preparingExpanded.footer)
  await win.screenshot({
    path: test.info().outputPath('upgrade-preparing-notes-open.png'),
    animations: 'disabled'
  })
  const preparing = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
  expect(preparing.ok).toBe(true)
  await cancelPreparation.click()
  await expect(panel.locator('strong')).toHaveText('已取消', {
    timeout: E2E_TIMEOUT.operation
  })
  expect(await readMutations(fixture.mutationLog)).toEqual([])

  // 取消后在同一应用重新授权正常升级，验证准备取消没有妨碍后续切换。
  await expect(win.getByTestId('upgrade-confirm-cancel')).toBeVisible()
  await win.getByTestId('upgrade-confirm-cancel').click()
  await expect(dialog).toBeHidden()
  await setFixtureDelay(E2E_TIMEOUT.test)
  await win.getByTestId('plugin-check-demo-plugin').click()
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
  await openUpgradeConfirmation(win)
  const switchingDialog = win.getByTestId('upgrade-confirm-dialog')
  await win.getByTestId('upgrade-confirm-submit').click()
  const switchingPanel = switchingDialog
    .locator('.modal-foot-copy')
    .getByTestId('plugin-operation-panel')
  await expect(switchingPanel.locator('strong')).toHaveText('移除旧版本', {
    timeout: E2E_TIMEOUT.operation
  })
  const operations = await win.evaluate((id) => window.dshHub.plugin.operations(id), instanceId)
  expect(operations.ok).toBe(true)
  if (!operations.ok) throw new Error('Operation snapshots are required for footer verification')
  const removing = operations.value.find((operation) => operation.phase === 'removing')
  expect(removing?.detail).toBeTruthy()
  await expect(switchingPanel).not.toContainText(removing!.operationId)
  await expect(switchingPanel).not.toContainText(removing!.detail!)
  await expect(switchingPanel.getByTestId('plugin-operation-cancel')).toHaveCount(0)
  await expect(
    switchingDialog.locator('.modal-body').getByTestId('plugin-operation-panel')
  ).toHaveCount(0)

  await setFixtureDelay(0)
  const path = test.info().outputPath('upgrade-modal-geometry.json')
  await writeFile(
    path,
    JSON.stringify({ evidence, preparingExpanded, preparing, removing, rendererErrors }, null, 2),
    'utf8'
  )
  await test.info().attach('upgrade-modal-geometry', { path, contentType: 'application/json' })
  await expect(switchingDialog).toBeHidden({ timeout: E2E_TIMEOUT.operation })
  expect((await readMutations(fixture.mutationLog)).map((mutation) => mutation.cmd)).toEqual([
    'remove',
    'add'
  ])
})
