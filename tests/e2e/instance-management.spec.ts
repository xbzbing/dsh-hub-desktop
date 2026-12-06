import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { e2eDataDir } from './data-dir'
import { launchPluginApp, openDetail, seedInstance, seedPluginFixture } from './plugins-fixture'
import {
  buildManagementFixture,
  FIXTURE_COMMAND,
  FIXTURE_ERROR,
  FIXTURE_LATEST,
  FIXTURE_VERSION,
  fixtureAction,
  launchManagementFixture
} from './instance-management-fixture'
import type { ManagementFixtureControl } from './instance-management-fixture'
import type { DshVersionCheck } from '../../src/shared/contracts'
import { createTranslator } from '../../src/shared/i18n'

const DATA_DIR = e2eDataDir('e2e-instance-management-ipc')
const HARNESS_DIR = e2eDataDir('e2e-instance-management-renderer')
const SHOT_DIR = resolve('docs/local')
const UPDATE: DshVersionCheck = {
  current: FIXTURE_VERSION,
  latest: FIXTURE_LATEST,
  hasUpdate: true,
  canUpgrade: true
}

async function resize(app: ElectronApplication, width: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, width) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) throw new Error('Missing fixture window')
    window.setMinimumSize(0, 0)
    window.setContentSize(width, 960)
  }, width)
}

async function assertNoOverflow(win: Page): Promise<void> {
  const result = await win.getByTestId('view-detail').evaluate((detail) => {
    const grid = detail.querySelector('.instance-management-grid') ?? detail
    const bounds = grid.getBoundingClientRect()
    const runtime = grid.querySelector('[data-testid="runtime-card"]')?.getBoundingClientRect()
    const connection = grid
      .querySelector('[data-testid="connection-card"]')
      ?.getBoundingClientRect()
    if (!runtime || !connection) throw new Error('Missing management cards for layout check')
    const alignmentError =
      window.innerWidth > 1100
        ? Math.max(
            Math.abs(runtime.top - connection.top),
            Math.abs(runtime.bottom - connection.bottom)
          )
        : Math.max(
            Math.abs(runtime.left - connection.left),
            Math.abs(runtime.right - connection.right),
            runtime.bottom - connection.top
          )
    const escaped = Array.from(
      grid.querySelectorAll<HTMLElement>('.card, button, dd, summary, input')
    )
      .filter((element) => element.getClientRects().length > 0)
      .filter((element) => {
        const rect = element.getBoundingClientRect()
        return rect.left < bounds.left - 1 || rect.right > bounds.right + 1
      })
      .map((element) => element.dataset.testid ?? element.tagName)
    return {
      escaped,
      alignmentError,
      cards: { runtime: runtime.toJSON(), connection: connection.toJSON() },
      gridOverflow: grid.scrollWidth - grid.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bounds: { left: bounds.left, right: bounds.right, width: bounds.width },
      overflowNodes: Array.from(grid.querySelectorAll<HTMLElement>('*'))
        .filter((element) => {
          const rect = element.getBoundingClientRect()
          return (
            element.getClientRects().length > 0 &&
            (rect.left < bounds.left - 1 ||
              rect.right > bounds.right + 1 ||
              element.scrollWidth > element.clientWidth + 1)
          )
        })
        .map((element) => {
          const rect = element.getBoundingClientRect()
          const style = getComputedStyle(element)
          return {
            tag: element.tagName,
            testId: element.dataset.testid,
            className: element.getAttribute('class'),
            card: element.closest('.card')?.getAttribute('data-testid'),
            left: rect.left,
            right: rect.right,
            width: rect.width,
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
            display: style.display,
            visibility: style.visibility,
            opacity: style.opacity,
            position: style.position,
            overflowX: style.overflowX
          }
        })
        .slice(0, 30)
    }
  })
  if (
    result.escaped.length ||
    result.alignmentError > 1 ||
    result.gridOverflow > 1 ||
    result.pageOverflow > 1
  ) {
    await test.info().attach('management-overflow-dom', {
      body: JSON.stringify(result, null, 2),
      contentType: 'application/json'
    })
    await test.info().attach('management-overflow-screenshot', {
      body: await win.screenshot(),
      contentType: 'image/png'
    })
  }
  expect(result.escaped).toEqual([])
  expect(result.alignmentError, JSON.stringify(result.cards, null, 2)).toBeLessThanOrEqual(1)
  expect(result.gridOverflow, JSON.stringify(result, null, 2)).toBeLessThanOrEqual(1)
  expect(result.pageOverflow).toBeLessThanOrEqual(1)
}

async function layout(
  win: Page
): Promise<{ height: number; actionsTop: number; buttonTop: number }> {
  return win.getByTestId('runtime-card').evaluate((card) => {
    const version = card.querySelector('[data-testid="version-manage"]')
    const actions = card.querySelector('[data-testid="runtime-actions"]')
    const button = card.querySelector('[data-testid="open-view-btn"]')
    if (!version || !actions || !button) throw new Error('Missing management geometry selectors')
    const top = card.getBoundingClientRect().top
    return {
      height: version.getBoundingClientRect().height,
      actionsTop: actions.getBoundingClientRect().top - top,
      buttonTop: button.getBoundingClientRect().top - top
    }
  })
}

async function assertStable(
  win: Page,
  baseline: Awaited<ReturnType<typeof layout>>
): Promise<void> {
  await expect
    .poll(async () => {
      const current = await layout(win)
      return Math.max(
        Math.abs(current.height - baseline.height),
        Math.abs(current.actionsTop - baseline.actionsTop),
        Math.abs(current.buttonTop - baseline.buttonTop)
      )
    })
    .toBeLessThanOrEqual(1)
  const centers = await win.getByTestId('version-manage').evaluate((control) => {
    if (window.innerWidth <= 480) return null
    const icon = control.querySelector('.dsh-version-control__icon')
    const primary = control.querySelector('.dsh-version-control__actions > button:first-child')
    if (!icon || !primary) throw new Error('Missing version icon or primary action')
    const bounds = control.getBoundingClientRect()
    const center = bounds.top + bounds.height / 2
    const centerOf = (element: Element): number => {
      const rect = element.getBoundingClientRect()
      return rect.top + rect.height / 2
    }
    return { icon: centerOf(icon) - center, primary: centerOf(primary) - center }
  })
  if (centers) {
    expect(Math.abs(centers.icon), JSON.stringify(centers)).toBeLessThanOrEqual(1)
    expect(Math.abs(centers.primary), JSON.stringify(centers)).toBeLessThanOrEqual(1)
  }
  await assertNoOverflow(win)
}

async function assertSettingHints(win: Page, language: 'zh' | 'en'): Promise<void> {
  const t = createTranslator(language)
  const connection = win.getByTestId('connection-card')
  const connectionBounds = await connection.boundingBox()
  if (!connectionBounds) throw new Error('Missing connection card')
  for (const [settingId, hintKey] of [
    ['detail-autostart-setting', 'detail.autoStartHint'],
    ['detail-autorestart-setting', 'detail.autoRestartHint']
  ] as const) {
    const row = connection.getByTestId(settingId)
    await expect(row.locator('.instance-setting-copy > p')).toHaveCount(0)
    const tip = row.locator('.instance-setting-title .info-tip')
    const trigger = tip.locator('.info-tip-btn')
    const bubble = tip.locator('.info-tip-bubble')
    await expect(tip).toHaveCount(1)
    await win.getByTestId('edit-btn').focus()
    await win.getByTestId('runtime-version').hover()
    await expect(bubble).toHaveCSS('opacity', '0')
    await expect(bubble).toHaveText(t(hintKey))
    const bubbleId = await bubble.getAttribute('id')
    if (!bubbleId) throw new Error('Tooltip must have an accessible description id')
    await expect(trigger).toHaveAttribute('aria-describedby', bubbleId)
    for (const input of ['hover', 'keyboard'] as const) {
      if (input === 'hover') {
        await trigger.hover()
      } else {
        await win.getByTestId('runtime-version').hover()
        await win.keyboard.press('Tab')
        await trigger.focus()
        await expect(trigger).toBeFocused()
      }
      await expect(bubble).toHaveCSS('opacity', '1')
      const bounds = await bubble.boundingBox()
      if (!bounds) throw new Error('Missing visible tooltip')
      expect(bounds.x).toBeGreaterThanOrEqual(connectionBounds.x - 1)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(
        connectionBounds.x + connectionBounds.width + 1
      )
      await assertNoOverflow(win)
      await win.getByTestId('edit-btn').focus()
      await win.getByTestId('runtime-version').hover()
      await expect(bubble).toHaveCSS('opacity', '0')
    }
  }
}

async function assertCardActions(
  win: Page,
  expected: { folder: boolean; disconnect: boolean; connectionButtons: number }
): Promise<void> {
  const runtime = win.getByTestId('runtime-card')
  const connection = win.getByTestId('connection-card')
  await expect(runtime.locator('dt')).toHaveCount(0)
  await expect(runtime.locator('.runtime-facts')).toHaveCount(0)
  await expect(connection.getByTestId('open-instance-dir-btn')).toHaveCount(0)
  await expect(connection.getByTestId('disconnect-view-btn')).toHaveCount(0)
  await expect(connection.locator(':scope > .row > button')).toHaveCount(expected.connectionButtons)
  await expect(runtime.getByTestId('open-in-browser-btn')).toHaveCount(0)
  await expect(runtime.getByTestId('copy-token-btn')).toHaveCount(0)
  await expect(connection.getByTestId('open-in-browser-btn')).toHaveCount(
    expected.connectionButtons >= 2 ? 1 : 0
  )
  await expect(connection.getByTestId('copy-token-btn')).toHaveCount(
    expected.connectionButtons === 3 ? 1 : 0
  )
  const folder = runtime.getByTestId('open-instance-dir-btn')
  await expect(folder).toHaveCount(expected.folder ? 1 : 0)
  if (expected.folder) {
    const addressLabel = connection.locator('.connection-endpoint dt.connection-endpoint-label')
    await expect(addressLabel).toHaveCount(1)
    await expect(addressLabel).toHaveText(/地址|Address/)
    const labelStyle = await addressLabel.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return {
        width: bounds.width,
        height: bounds.height,
        position: style.position,
        clipPath: style.clipPath
      }
    })
    expect(labelStyle.width).toBeLessThanOrEqual(1)
    expect(labelStyle.height).toBeLessThanOrEqual(1)
    expect(labelStyle.position).toBe('absolute')
    expect(labelStyle.clipPath).not.toBe('none')
    const extraLineHeight = await connection
      .locator('.connection-endpoint')
      .evaluate((endpoint) => {
        const address = endpoint.querySelector('dd')
        if (!address) throw new Error('Missing semantic address definition')
        const style = getComputedStyle(endpoint)
        return (
          endpoint.getBoundingClientRect().height -
          address.getBoundingClientRect().height -
          Number.parseFloat(style.paddingTop) -
          Number.parseFloat(style.paddingBottom) -
          Number.parseFloat(style.borderTopWidth) -
          Number.parseFloat(style.borderBottomWidth)
        )
      })
    expect(Math.abs(extraLineHeight)).toBeLessThanOrEqual(1)
    await expect(
      runtime.locator('.management-card-head').getByTestId('open-instance-dir-btn')
    ).toBeVisible()
    await expect(folder).toHaveClass(/\bbtn-icon\b/)
    await expect(folder.locator('svg')).toHaveCount(1)
    await expect(folder).toHaveText('')
    await expect(folder).toHaveAccessibleName(/打开实例目录|Open instance folder/)
    const label = await folder.getAttribute('aria-label')
    if (!label) throw new Error('Folder icon must keep its accessible name')
    await expect(folder).toHaveAttribute('title', label)
  }
  await expect(runtime.getByTestId('disconnect-view-btn')).toHaveCount(expected.disconnect ? 1 : 0)
  if (expected.disconnect) {
    await expect(
      runtime.getByTestId('runtime-actions').getByTestId('disconnect-view-btn')
    ).toBeVisible()
    await expect(
      runtime.locator('.runtime-workspace-actions').getByTestId('open-view-btn')
    ).toBeVisible()
    await expect(
      runtime.locator('.runtime-workspace-actions').getByTestId('disconnect-view-btn')
    ).toBeVisible()
  }
}

test.describe('compiled application + isolated real IPC', () => {
  let app: ElectronApplication
  let win: Page
  let id: string
  const pageErrors: string[] = []

  test.beforeAll(async () => {
    await seedPluginFixture(DATA_DIR)
    ;({ app, win } = await launchPluginApp(DATA_DIR, { DSH_HUB_E2E_HIDDEN: '1' }))
    win.on('pageerror', (error) => pageErrors.push(error.message))
    id = await seedInstance(win, DATA_DIR)
    await openDetail(win)
    await mkdir(SHOT_DIR, { recursive: true })
  })

  test.afterAll(async () => {
    await app?.close()
  })

  test('runtime first; stopped permissions; switches persist without a save button', async () => {
    const cards = win.locator('.instance-management-grid > [data-testid]')
    await expect(cards.first()).toHaveAttribute('data-testid', 'runtime-card')
    await expect(cards.nth(1)).toHaveAttribute('data-testid', 'connection-card')
    await expect(win.getByTestId('version-manage')).toBeVisible()
    await assertCardActions(win, { folder: true, disconnect: false, connectionButtons: 1 })
    await expect(win.getByTestId('runtime-card')).not.toContainText(DATA_DIR)
    await expect(win.getByTestId('open-instance-dir-btn')).toBeVisible()
    await expect(win.getByTestId('open-view-btn')).toBeEnabled()
    await expect(win.getByTestId('restart-btn')).toHaveCount(0)
    await expect(win.getByTestId('stop-btn')).toHaveCount(0)

    for (const [selector, field] of [
      ['detail-autostart', 'autoStart'],
      ['detail-autorestart', 'autoRestart']
    ] as const) {
      const toggle = win.getByTestId(selector)
      await toggle.click()
      await expect
        .poll(async () =>
          win.evaluate(
            async ({ id, field }) => {
              const record = await window.dshHub.instances.get(id)
              return record.ok && record.value?.transport === 'local' ? record.value[field] : null
            },
            { id, field }
          )
        )
        .toBe(true)
      await expect(toggle).toBeChecked()
      await toggle.click()
      await expect(toggle).not.toBeChecked()
    }
    await assertSettingHints(win, 'zh')
    await assertNoOverflow(win)
    expect(pageErrors).toEqual([])
  })

  test('only fixture runtime starts; managed controls and keyboard command disclosure remain available', async () => {
    await win.evaluate(() => window.dshHub.settings.update({ language: 'en' }))
    await win.reload()
    await expect(win.getByTestId('runtime-card')).toBeVisible()
    await resize(app, 1101)
    const shell = win.getByTestId('app-shell')
    if (await shell.evaluate((element) => element.classList.contains('rail'))) {
      await win.getByTestId('sidebar-collapse-btn').click()
    }
    await expect(shell).not.toHaveClass(/\brail\b/)
    const started = await win.evaluate((id) => window.dshHub.runtime.start(id), id)
    expect(started.ok).toBe(true)
    try {
      await expect(win.getByTestId('restart-btn')).toBeEnabled()
      await expect(win.getByTestId('stop-btn')).toBeEnabled()
      await expect(win.getByTestId('open-in-browser-btn')).toBeVisible()
      await expect(win.getByTestId('copy-token-btn')).toBeVisible()
      await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
      await assertNoOverflow(win)
      await win.screenshot({
        path: join(SHOT_DIR, 'instance-management-en-running-1101.png'),
        animations: 'disabled'
      })
      const command = win.getByTestId('runtime-command')
      await expect(command).not.toHaveAttribute('open', '')
      await command.locator('summary').focus()
      await win.keyboard.press('Enter')
      await expect(command).toHaveAttribute('open', '')
      const record = await win.evaluate((id) => window.dshHub.instances.get(id), id)
      expect(record.ok).toBe(true)
      if (!record.ok || record.value?.transport !== 'local' || !record.value.runCommand) {
        throw new Error('Fixture start did not persist its command')
      }
      await expect(command).toContainText(record.value.runCommand)
      await win.keyboard.press('Enter')
      await expect(command).not.toHaveAttribute('open', '')
      await win.evaluate(() => window.dshHub.settings.update({ language: 'zh', theme: 'light' }))
      await resize(app, 1280)
      await win.reload()
      await expect(win.getByTestId('stop-btn')).toBeEnabled()
      await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
      for (const action of [
        'open-in-browser-btn',
        'copy-token-btn',
        'open-instance-dir-btn',
        'disconnect-view-btn'
      ]) {
        await expect(win.getByTestId(action)).toBeVisible()
      }
      const runtime = await win.getByTestId('runtime-card').boundingBox()
      const connection = await win.getByTestId('connection-card').boundingBox()
      if (!runtime || !connection) throw new Error('Missing management cards for panel capture')
      const left = Math.floor(Math.min(runtime.x, connection.x))
      const top = Math.floor(Math.min(runtime.y, connection.y))
      const right = Math.ceil(Math.max(runtime.x + runtime.width, connection.x + connection.width))
      const bottom = Math.ceil(
        Math.max(runtime.y + runtime.height, connection.y + connection.height)
      )
      await win.screenshot({
        path: join(SHOT_DIR, 'instance-management-panel.png'),
        animations: 'disabled',
        clip: { x: left, y: top, width: right - left, height: bottom - top }
      })
      expect(pageErrors).toEqual([])
    } finally {
      const stopped = await win.evaluate((id) => window.dshHub.runtime.stop(id), id)
      expect(stopped.ok).toBe(true)
    }
  })

  test('compiled renderer captures light, dark and narrow layouts in its isolated profile', async () => {
    await resize(app, 1280)
    await win.evaluate(() => window.dshHub.settings.update({ theme: 'light', language: 'zh' }))
    await win.reload()
    await expect(win.getByTestId('runtime-card')).toBeVisible()
    await assertCardActions(win, { folder: true, disconnect: false, connectionButtons: 1 })
    await assertNoOverflow(win)
    await win.screenshot({
      path: join(SHOT_DIR, 'instance-management-light.png'),
      animations: 'disabled'
    })
    await win.getByTestId('theme-toggle').click()
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark')
    await assertNoOverflow(win)
    await win.screenshot({
      path: join(SHOT_DIR, 'instance-management-dark.png'),
      animations: 'disabled'
    })
    await resize(app, 760)
    await assertNoOverflow(win)
    await win.screenshot({
      path: join(SHOT_DIR, 'instance-management-narrow.png'),
      animations: 'disabled'
    })
    expect(pageErrors).toEqual([])
  })
})

test.describe('fixture-layer renderer regression: real DetailView, hooks, store and CSS', () => {
  let app: ElectronApplication
  let win: Page
  const pageErrors: string[] = []

  test.beforeAll(async () => {
    const main = await buildManagementFixture(HARNESS_DIR)
    ;({ app, win } = await launchManagementFixture(HARNESS_DIR, main))
    win.on('pageerror', (error) => pageErrors.push(error.message))
    await mkdir(SHOT_DIR, { recursive: true })
  })

  test.beforeEach(async () => {
    await fixtureAction(win, 'selectMode', ['hub'])
    await expect(win.getByTestId('check-version-btn')).toBeEnabled()
  })

  test.afterEach(() => {
    expect(pageErrors).toEqual([])
  })

  test.afterAll(async () => {
    await app?.close()
  })

  for (const language of ['zh', 'en'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1440, 1101, 1024, 768, 320]) {
        test(`${language}/${theme}/${width}: all version phases preserve update area and action geometry`, async () => {
          await fixtureAction(win, 'configure', [language, theme])
          await resize(app, width)
          await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
          await assertSettingHints(win, language)
          await expect(win.getByTestId('version-manage')).toBeVisible()
          await expect(win.getByTestId('runtime-card')).not.toContainText('/isolated/long-path/')
          await expect(
            win.getByTestId('connection-card').locator('.connection-endpoint dd')
          ).toHaveText('127.0.0.1:3080')
          const baseline = await layout(win)
          expect(baseline.height).toBeGreaterThan(0)
          await assertStable(win, baseline)
          await win.getByTestId('check-version-btn').click()
          await expect(win.getByTestId('check-version-btn')).toBeDisabled()
          await assertStable(win, baseline)
          await fixtureAction(win, 'finishCheck', [UPDATE])
          await expect(win.getByTestId('upgrade-btn')).toBeEnabled()
          await expect(win.getByTestId('check-version-btn')).toBeEnabled()
          await assertStable(win, baseline)

          await win.getByTestId('check-version-btn').click()
          await fixtureAction(win, 'finishCheck', [
            {
              ...UPDATE,
              hasUpdate: false
            }
          ])
          await expect(win.getByTestId('version-check-result')).toBeVisible()
          await expect(win.getByTestId('upgrade-btn')).toHaveCount(0)
          await assertStable(win, baseline)
          if (language === 'zh' && theme === 'light' && width === 1440) {
            await win.getByTestId('version-manage').screenshot({
              path: join(SHOT_DIR, 'instance-management-version-latest.png'),
              animations: 'disabled'
            })
          }

          await win.getByTestId('check-version-btn').click()
          await fixtureAction(win, 'finishCheck', [FIXTURE_ERROR])
          await expect(win.getByTestId('check-retry-btn')).toBeEnabled()
          await assertStable(win, baseline)
          await expect(win.getByTestId('version-manage')).toContainText(FIXTURE_ERROR)
          const errorDetails = win.getByTestId('version-manage').locator('details')
          await expect(errorDetails).not.toHaveAttribute('open', '')
          await expect(errorDetails.locator('.dsh-version-control__details-body')).toBeHidden()
          await errorDetails.locator('summary').focus()
          await win.keyboard.press('Enter')
          await expect(errorDetails.locator('pre')).toBeVisible()
          await expect(errorDetails.locator('pre')).toHaveText(FIXTURE_ERROR)
          const detailsBody = errorDetails.locator('.dsh-version-control__details-body')
          await expect(detailsBody).toBeVisible()
          await expect(detailsBody).toHaveCSS('border-top-width', '1px')
          await expect(detailsBody).toHaveCSS('border-top-style', 'solid')
          const borderColor = await detailsBody.evaluate(
            (element) => getComputedStyle(element).borderTopColor
          )
          expect(borderColor).not.toBe('rgba(0, 0, 0, 0)')
          expect(borderColor).not.toBe('transparent')
          await assertNoOverflow(win)
          await win.keyboard.press('Enter')
          await expect(errorDetails).not.toHaveAttribute('open', '')
          await assertStable(win, baseline)

          await win.getByTestId('check-retry-btn').click()
          await fixtureAction(win, 'finishCheck', [UPDATE])
          await expect(win.getByTestId('version-manage').locator('details')).not.toHaveAttribute(
            'open',
            ''
          )
          await expect(win.getByTestId('version-manage').locator('details')).toBeHidden()
          await win.getByTestId('upgrade-btn').click()
          // No progress event has been emitted: the request itself must already lock both actions.
          await expect(win.getByTestId('upgrade-btn')).toBeDisabled()
          await expect(win.getByTestId('check-version-btn')).toBeDisabled()
          await assertStable(win, baseline)
          await fixtureAction(win, 'progress', ['checking'])
          await fixtureAction(win, 'finishUpgrade', [])
          for (const phase of ['checking', 'downloading', 'installing'] as const) {
            await fixtureAction(win, 'progress', [phase])
            await expect(win.getByTestId('upgrade-progress')).toBeVisible()
            await expect(win.getByTestId('check-version-btn')).toBeDisabled()
            await expect(win.getByTestId('version-manage').getByRole('progressbar')).toHaveCount(0)
            await assertStable(win, baseline)
          }
          await fixtureAction(win, 'progress', ['error', FIXTURE_ERROR])
          await expect(win.getByTestId('upgrade-retry-btn')).toBeEnabled()
          await assertStable(win, baseline)
          await win.getByTestId('upgrade-retry-btn').click()
          await fixtureAction(win, 'finishUpgrade', [])
          await fixtureAction(win, 'progress', ['done'])
          await expect(win.getByTestId('upgrade-done')).toBeVisible()
          await expect(win.getByTestId('version-manage').getByRole('status')).toContainText(
            FIXTURE_LATEST
          )
          await expect(win.getByTestId('runtime-version')).toHaveText(FIXTURE_LATEST)
          await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
          await assertStable(win, baseline)

          const runtime = await win.getByTestId('runtime-card').boundingBox()
          const connection = await win.getByTestId('connection-card').boundingBox()
          if (!runtime || !connection) throw new Error('Missing cards')
          if (width > 1100) {
            expect(runtime.x).toBeLessThan(connection.x)
            expect(runtime.width).toBeGreaterThan(connection.width)
          } else {
            expect(runtime.y + runtime.height).toBeLessThanOrEqual(connection.y + 1)
          }
          await win.screenshot({
            path: join(SHOT_DIR, `instance-management-${language}-${theme}-${width}.png`),
            animations: 'disabled'
          })
        })
      }
    }
  }

  test('adopted runtime port drives both displayed and copied address without changing configured port', async () => {
    const initialCalls = await win.evaluate(
      () =>
        (window as unknown as { managementFixture: ManagementFixtureControl }).managementFixture
          .calls
    )
    for (const configured of [3000, null]) {
      await fixtureAction(win, 'selectMode', ['external'])
      await fixtureAction(win, 'configure', [configured === null ? 'en' : 'zh', 'light'])
      // A null configured port represents an omitted port after schema normalization.
      await fixtureAction(win, 'setPorts', [configured, 4180])
      const connection = win.getByTestId('connection-card')
      await expect(connection.locator('.connection-endpoint dd')).toHaveText('127.0.0.1:4180')
      await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
      await connection.getByRole('button', { name: /^(复制地址|Copy address)$/ }).click()
      const copied = await win.evaluate(() =>
        (
          window as unknown as { managementFixture: ManagementFixtureControl }
        ).managementFixture.calls.copiedAddresses.at(-1)
      )
      expect(copied).toBe('127.0.0.1:4180')
      const saved = await win.evaluate(() => window.dshHub.instances.get('fixture'))
      if (!saved.ok || saved.value?.transport !== 'local') {
        throw new Error('Missing adopted local fixture record')
      }
      expect(saved.value.port).toBe(configured)
      await assertNoOverflow(win)
    }
    const finalCalls = await win.evaluate(
      () =>
        (window as unknown as { managementFixture: ManagementFixtureControl }).managementFixture
          .calls
    )
    expect(finalCalls.copiedAddresses.slice(initialCalls.copiedAddresses.length)).toEqual([
      '127.0.0.1:4180',
      '127.0.0.1:4180'
    ])
    expect(finalCalls.updates).toEqual(initialCalls.updates)
  })

  test('long command is collapsed by default and keyboard reveals the complete selectable text', async () => {
    const command = win.getByTestId('runtime-command')
    await expect(command).not.toHaveAttribute('open', '')
    const summary = command.locator('summary')
    await summary.focus()
    await win.keyboard.press('Space')
    await expect(command).toHaveAttribute('open', '')
    await expect(command).toContainText(FIXTURE_COMMAND)
    expect(
      await command.locator('pre').evaluate((element) => getComputedStyle(element).userSelect)
    ).toBe('text')
    await assertNoOverflow(win)
    await win.keyboard.press('Space')
    await expect(command).not.toHaveAttribute('open', '')
  })

  test('real immediate-save handler disables both switches until resolved, including failure recovery', async () => {
    const autoStart = win.getByTestId('detail-autostart')
    const autoRestart = win.getByTestId('detail-autorestart')
    await autoStart.click()
    await expect(autoStart).toBeDisabled()
    await expect(autoRestart).toBeDisabled()
    await fixtureAction(win, 'finishSave', [])
    await expect(autoStart).toBeChecked()
    await expect(autoRestart).toBeEnabled()

    await autoRestart.focus()
    await win.keyboard.press('Space')
    await expect(autoStart).toBeDisabled()
    await expect(autoRestart).toBeDisabled()
    await fixtureAction(win, 'finishSave', [true])
    await expect(autoRestart).not.toBeChecked()
    await expect(autoStart).toBeEnabled()
    const calls = await win.evaluate(
      () =>
        (window as unknown as { managementFixture: ManagementFixtureControl }).managementFixture
          .calls
    )
    expect(calls.updates.slice(-2)).toEqual([{ autoStart: true }, { autoRestart: true }])
  })

  test('recheck clears a rejected upgrade and a previous error phase without hiding the successful result', async () => {
    await win.getByTestId('check-version-btn').click()
    await fixtureAction(win, 'finishCheck', [UPDATE])
    await win.getByTestId('upgrade-btn').click()
    await fixtureAction(win, 'finishUpgrade', [FIXTURE_ERROR])
    await expect(win.getByTestId('upgrade-retry-btn')).toBeEnabled()
    const details = win.getByTestId('version-manage').locator('details')
    await details.locator('summary').focus()
    await win.keyboard.press('Enter')
    await expect(details).toHaveAttribute('open', '')
    await fixtureAction(win, 'progress', ['error', 'no-error'])
    await expect(details).not.toHaveAttribute('open', '')
    await expect(details.locator('pre')).toHaveText('no-error')
    await details.locator('summary').focus()
    await win.keyboard.press('Enter')
    await expect(details).toHaveAttribute('open', '')
    await win.getByTestId('check-version-btn').click()
    await expect(details).not.toHaveAttribute('open', '')
    await expect(details).toBeHidden()
    await fixtureAction(win, 'finishCheck', [{ ...UPDATE, hasUpdate: false }])
    await expect(win.getByTestId('version-check-result')).toBeVisible()
    await expect(win.getByTestId('upgrade-error')).toHaveCount(0)

    await win.getByTestId('check-version-btn').click()
    await fixtureAction(win, 'finishCheck', [UPDATE])
    await win.getByTestId('upgrade-btn').click()
    await fixtureAction(win, 'finishUpgrade', [])
    await fixtureAction(win, 'progress', ['error', FIXTURE_ERROR])
    await expect(win.getByTestId('upgrade-retry-btn')).toBeEnabled()
    await win.getByTestId('check-version-btn').click()
    await fixtureAction(win, 'finishCheck', [
      {
        ...UPDATE,
        latest: `0.2.2-rc.${'long-version-segment-'.repeat(12)}1`
      }
    ])
    await expect(win.getByTestId('version-check-result')).toBeVisible()
    await expect(win.getByTestId('upgrade-error')).toHaveCount(0)
    await expect(win.getByTestId('upgrade-btn')).toBeEnabled()
    await assertNoOverflow(win)
  })

  test('hub/path are controllable; adopted process and remote instance never expose local control', async () => {
    for (const mode of ['hub', 'path'] as const) {
      await fixtureAction(win, 'selectMode', [mode])
      await expect(win.getByTestId('restart-btn')).toBeEnabled()
      await expect(win.getByTestId('stop-btn')).toBeEnabled()
      await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
    }
    const target = await win.evaluate(() => window.dshHub.instances.get('fixture'))
    if (!target.ok || !target.value) throw new Error('Missing selected fixture record')
    await win.getByTestId('runtime-card').getByTestId('open-instance-dir-btn').click()
    await win.getByTestId('runtime-card').getByTestId('disconnect-view-btn').click()
    await expect(win.getByTestId('disconnect-view-btn')).toHaveCount(0)
    await expect(win.getByTestId('restart-btn')).toBeEnabled()
    await expect(win.getByTestId('stop-btn')).toBeEnabled()
    const calls = await win.evaluate(
      () =>
        (window as unknown as { managementFixture: ManagementFixtureControl }).managementFixture
          .calls
    )
    expect(calls.openDirectory).toEqual([target.value.id])
    expect(calls.disconnectView).toEqual([target.value.id])

    await fixtureAction(win, 'selectMode', ['stopped'])
    await assertCardActions(win, { folder: true, disconnect: false, connectionButtons: 1 })
    await expect(win.getByTestId('restart-btn')).toHaveCount(0)
    await expect(win.getByTestId('stop-btn')).toHaveCount(0)
    await fixtureAction(win, 'selectMode', ['external'])
    await assertCardActions(win, { folder: true, disconnect: true, connectionButtons: 3 })
    await expect(win.getByTestId('restart-btn')).toHaveCount(0)
    await expect(win.getByTestId('stop-btn')).toHaveCount(0)
    await expect(win.getByTestId('runtime-command')).toHaveCount(0)
    await win.getByTestId('check-version-btn').click()
    await fixtureAction(win, 'finishCheck', [
      {
        ...UPDATE,
        canUpgrade: false,
        reason: 'runtime-external' as const
      }
    ])
    await expect(win.getByTestId('upgrade-btn')).toHaveCount(0)
    await expect(win.getByTestId('version-check-result')).toBeVisible()

    await fixtureAction(win, 'selectMode', ['http'])
    await assertCardActions(win, { folder: false, disconnect: true, connectionButtons: 2 })
    await expect(win.getByTestId('version-manage')).toHaveCount(0)
    await expect(win.getByTestId('detail-instance-management')).toHaveCount(0)
    await expect(win.getByTestId('restart-btn')).toHaveCount(0)
    await expect(win.getByTestId('stop-btn')).toHaveCount(0)
    const remote = await win.evaluate(() => window.dshHub.instances.get('fixture'))
    if (!remote.ok || !remote.value) throw new Error('Missing selected remote fixture record')
    await win.getByTestId('runtime-card').getByTestId('disconnect-view-btn').click()
    await assertCardActions(win, { folder: false, disconnect: false, connectionButtons: 2 })
    const finalCalls = await win.evaluate(
      () =>
        (window as unknown as { managementFixture: ManagementFixtureControl }).managementFixture
          .calls
    )
    expect(finalCalls.openDirectory).toEqual([target.value.id])
    expect(finalCalls.disconnectView).toEqual([target.value.id, remote.value.id])
  })
})
