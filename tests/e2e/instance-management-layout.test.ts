import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MANAGEMENT_CONTENT_WIDTHS,
  MANAGEMENT_LAYOUT_CASES,
  MANAGEMENT_LAYOUT_STATES
} from './instance-management-layout'

const spec = readFileSync(resolve('tests/e2e/instance-management.spec.ts'), 'utf8')
const fixture = readFileSync(resolve('tests/e2e/instance-management-fixture.ts'), 'utf8')
const layout = readFileSync(resolve('tests/e2e/instance-management-layout.ts'), 'utf8')
const matrix = spec.slice(
  spec.indexOf("test('desktop geometry covers"),
  spec.indexOf("for (const language of ['zh', 'en']", spec.indexOf("test('desktop geometry covers"))
)

describe('instance-management desktop coverage contract', () => {
  it('enumerates both languages and themes at all five real desktop content widths', () => {
    expect(MANAGEMENT_CONTENT_WIDTHS).toEqual([900, 1100, 1101, 1180, 1440])
    const keys = MANAGEMENT_LAYOUT_CASES.map(
      ({ language, theme, width }) => `${language}/${theme}/${width}`
    )
    expect(keys).toHaveLength(20)
    expect(new Set(keys).size).toBe(20)
    for (const language of ['zh', 'en']) {
      for (const theme of ['light', 'dark']) {
        for (const width of MANAGEMENT_CONTENT_WIDTHS) {
          expect(keys).toContain(`${language}/${theme}/${width}`)
        }
      }
    }
  })

  it('runs every display state through the same full desktop traversal and baseline check', () => {
    expect(MANAGEMENT_LAYOUT_STATES).toEqual([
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
    ])
    const visited = Array.from(
      matrix.matchAll(/await desktopState\('([^']+)'\)/g),
      (match) => match[1]
    )
    expect(visited).toEqual([...MANAGEMENT_LAYOUT_STATES])
    const traversal = matrix.slice(0, matrix.indexOf("await desktopState('idle')"))
    expect(traversal).toContain('of MANAGEMENT_LAYOUT_CASES)')
    expect(traversal).toContain("fixtureAction(win, 'configure', [language, theme])")
    expect(traversal).toContain('resizeManagementContent(app, win, width)')
    expect(traversal).toContain('managementGeometry(win)')
    expect(traversal).toContain('baselines.get(key)')
    expect(traversal).toContain('assertManagementGeometry(win, geometry, baseline)')
    expect(traversal).not.toMatch(/\.(click|hover|focus)\(|keyboard\./)
    expect(visited.length * MANAGEMENT_LAYOUT_CASES.length).toBe(240)
  })

  it('keeps trusted version behavior and setting hints outside the layout multiplication', () => {
    const behavior = spec.slice(
      spec.indexOf("test('real clicks preserve"),
      spec.indexOf("test('desktop geometry covers")
    )
    for (const action of [
      'check-version-btn',
      'check-retry-btn',
      'upgrade-btn',
      'upgrade-retry-btn'
    ]) {
      expect(behavior).toContain(`getByTestId('${action}').click()`)
    }
    expect(behavior).toContain('upgrade request locks before any IPC receipt or progress event')
    expect(behavior).toContain('toBeDisabled()')
    expect(behavior).toContain("win.keyboard.press('Enter')")
    expect(matrix).not.toContain('assertSettingHints')
    expect(matrix).not.toContain('assertCardActions')
  })

  it('preserves the native minimum and distinguishes outer frame from measured content', () => {
    for (const source of [spec, fixture, layout]) {
      expect(source).not.toMatch(/setMinimumSize\s*\(/)
    }
    expect(fixture).toContain('minWidth: 900, minHeight: 600')
    expect(spec).toContain('window.getMinimumSize()')
    expect(spec).toContain('window.setSize(900, 600)')
    expect(spec).toContain('window.getContentSize()')
    expect(layout).toContain('window.setContentSize(width, 960)')
    expect(layout).toContain('window.innerWidth)).toBe(width)')
  })

  it('inherits hidden mode instead of forcing it on CI or local runs', () => {
    for (const source of [spec, fixture]) {
      expect(source).not.toMatch(
        /DSH_HUB_E2E_HIDDEN\s*:\s*['"]1['"]|DSH_HUB_E2E_HIDDEN\s*=\s*['"]1['"]/
      )
    }
    expect(fixture).toContain('env: e2eEnv(dataDir)')
    expect(fixture).toContain('const hidden = process.env.DSH_HUB_E2E_HIDDEN === "1"')
    expect(fixture).toContain('if (hidden) app.dock?.hide()')
    expect(fixture).toContain('if (!hidden) window.show()')
  })

  it('does not collect full-DOM computed styles on successful geometry measurements', () => {
    const measurement = layout.slice(
      layout.indexOf('export async function managementGeometry'),
      layout.indexOf('export type ManagementGeometry')
    )
    expect(measurement).not.toContain('getComputedStyle')
    expect(measurement).not.toContain("querySelectorAll<HTMLElement>('*')")
    const diagnostics = layout.slice(
      layout.indexOf('export async function assertManagementGeometry')
    )
    expect(diagnostics.indexOf('if (')).toBeLessThan(diagnostics.indexOf('const overflowNodes'))
    expect(diagnostics).toContain('management-overflow-dom')
    expect(diagnostics).toContain('management-overflow-screenshot')
  })
})
