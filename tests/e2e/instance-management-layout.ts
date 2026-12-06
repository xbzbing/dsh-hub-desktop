import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'

export const MANAGEMENT_CONTENT_WIDTHS = [900, 1100, 1101, 1180, 1440] as const
export const MANAGEMENT_LAYOUT_CASES = (['zh', 'en'] as const).flatMap((language) =>
  (['light', 'dark'] as const).flatMap((theme) =>
    MANAGEMENT_CONTENT_WIDTHS.map((width) => ({ language, theme, width }))
  )
)
export const MANAGEMENT_LAYOUT_STATES = [
  'idle',
  'check-pending',
  'update-available',
  'up-to-date',
  'check-error',
  'check-error-expanded',
  'upgrade-request-pending',
  'checking',
  'downloading',
  'installing',
  'upgrade-error',
  'done'
] as const
export type ManagementLayoutState = (typeof MANAGEMENT_LAYOUT_STATES)[number]

/** Content breakpoints do not change the native window's minimum outer size. */
export async function resizeManagementContent(
  app: ElectronApplication,
  win: Page,
  width: number
): Promise<void> {
  await app.evaluate(({ BrowserWindow }, width) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) throw new Error('Missing management window')
    window.setContentSize(width, 960)
  }, width)
  await expect.poll(() => win.evaluate(() => window.innerWidth)).toBe(width)
}

/** Read all card and version geometry together; no full-DOM style scan on the success path. */
export async function managementGeometry(win: Page) {
  return win.getByTestId('view-detail').evaluate((detail) => {
    const grid = detail.querySelector('.instance-management-grid') ?? detail
    const bounds = grid.getBoundingClientRect()
    const runtime = grid.querySelector('[data-testid="runtime-card"]')?.getBoundingClientRect()
    const connection = grid
      .querySelector('[data-testid="connection-card"]')
      ?.getBoundingClientRect()
    if (!runtime || !connection) throw new Error('Missing management cards for layout check')
    const wide = window.innerWidth > 1100
    const alignmentError = wide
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
    const version = grid.querySelector('[data-testid="version-manage"]')
    let versionGeometry = null
    if (version) {
      const actions = grid.querySelector('[data-testid="runtime-actions"]')
      const button = grid.querySelector('[data-testid="open-view-btn"]')
      const icon = version.querySelector('.dsh-version-control__icon')
      const primary = version.querySelector('.dsh-version-control__actions > button:first-child')
      if (!actions || !button || !icon || !primary) {
        throw new Error('Missing management geometry selectors')
      }
      const rect = version.getBoundingClientRect()
      const center = rect.top + rect.height / 2
      const centerOf = (element: Element): number => {
        const rect = element.getBoundingClientRect()
        return rect.top + rect.height / 2
      }
      versionGeometry = {
        height: rect.height,
        actionsTop: actions.getBoundingClientRect().top - runtime.top,
        buttonTop: button.getBoundingClientRect().top - runtime.top,
        iconCenter: centerOf(icon) - center,
        primaryCenter: centerOf(primary) - center
      }
    }
    return {
      width: window.innerWidth,
      escaped,
      alignmentError,
      wideOrder: !wide || (runtime.left < connection.left && runtime.width > connection.width),
      cards: { runtime: runtime.toJSON(), connection: connection.toJSON() },
      gridOverflow: grid.scrollWidth - grid.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bounds: { left: bounds.left, right: bounds.right, width: bounds.width },
      version: versionGeometry
    }
  })
}

export type ManagementGeometry = Awaited<ReturnType<typeof managementGeometry>>
export type VersionGeometry = NonNullable<ManagementGeometry['version']>

export async function assertManagementGeometry(
  win: Page,
  result: ManagementGeometry,
  baseline?: VersionGeometry
): Promise<void> {
  const version = result.version
  const movement =
    baseline && version
      ? Math.max(
          Math.abs(version.height - baseline.height),
          Math.abs(version.actionsTop - baseline.actionsTop),
          Math.abs(version.buttonTop - baseline.buttonTop)
        )
      : 0
  const centering =
    baseline && version
      ? Math.max(Math.abs(version.iconCenter), Math.abs(version.primaryCenter))
      : 0
  if (
    result.escaped.length ||
    result.alignmentError > 1 ||
    !result.wideOrder ||
    result.gridOverflow > 1 ||
    result.pageOverflow > 1 ||
    (baseline && !version) ||
    movement > 1 ||
    centering > 1
  ) {
    const overflowNodes = await win.getByTestId('view-detail').evaluate((detail) => {
      const grid = detail.querySelector('.instance-management-grid') ?? detail
      const bounds = grid.getBoundingClientRect()
      return Array.from(grid.querySelectorAll<HTMLElement>('*'))
        .filter((element) => {
          const rect = element.getBoundingClientRect()
          return (
            element.getClientRects().length > 0 &&
            (rect.left < bounds.left - 1 ||
              rect.right > bounds.right + 1 ||
              element.scrollWidth > element.clientWidth + 1)
          )
        })
        .slice(0, 30)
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
    })
    await test.info().attach('management-overflow-dom', {
      body: JSON.stringify({ ...result, movement, centering, overflowNodes }, null, 2),
      contentType: 'application/json'
    })
    await test.info().attach('management-overflow-screenshot', {
      body: await win.screenshot(),
      contentType: 'image/png'
    })
  }
  expect(result.escaped).toEqual([])
  expect(result.alignmentError, JSON.stringify(result.cards)).toBeLessThanOrEqual(1)
  expect(result.wideOrder, JSON.stringify(result.cards)).toBe(true)
  expect(result.gridOverflow, JSON.stringify(result)).toBeLessThanOrEqual(1)
  expect(result.pageOverflow).toBeLessThanOrEqual(1)
  if (baseline) {
    expect(version).not.toBeNull()
    expect(movement, JSON.stringify({ version, baseline })).toBeLessThanOrEqual(1)
    expect(centering, JSON.stringify(version)).toBeLessThanOrEqual(1)
  }
}

export async function assertNoOverflow(win: Page): Promise<void> {
  await assertManagementGeometry(win, await managementGeometry(win))
}
