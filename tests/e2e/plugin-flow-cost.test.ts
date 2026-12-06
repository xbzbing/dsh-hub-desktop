import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

const sources = {
  flow: readFileSync('tests/e2e/plugin-updates-flow.spec.ts', 'utf8'),
  background: readFileSync('tests/e2e/plugins-upgrade-background.spec.ts', 'utf8')
}

function countCases(source: string): number {
  let count = 0
  const visit = (node: ts.Node, copies = 1): void => {
    if (ts.isForOfStatement(node)) {
      const expression = ts.isAsExpression(node.expression)
        ? node.expression.expression
        : node.expression
      if (ts.isArrayLiteralExpression(expression)) {
        visit(node.statement, copies * expression.elements.length)
        return
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === 'test') count += copies
    }
    ts.forEachChild(node, (child) => visit(child, copies))
  }
  visit(ts.createSourceFile('spec.ts', source, ts.ScriptTarget.Latest, true))
  return count
}

function bodyOf(source: string, title: string): string {
  const start = source.indexOf(`test('${title}'`)
  expect(start, `Missing behavioral case: ${title}`).toBeGreaterThanOrEqual(0)
  const next = source.indexOf('\ntest(', start + 1)
  return source.slice(start, next < 0 ? undefined : next)
}

function expectOrdered(source: string, fragments: string[]): void {
  let previous = -1
  for (const fragment of fragments) {
    const at = source.indexOf(fragment, previous + 1)
    expect(at, `Missing or out-of-order: ${fragment}`).toBeGreaterThan(previous)
    previous = at
  }
}

describe('plugin flow fixture cost and coverage', () => {
  it('retains all twelve flow cases and three background cases', () => {
    expect(countCases(sources.flow)).toBe(12)
    expect(countCases(sources.background)).toBe(3)
    for (const source of Object.values(sources)) {
      expect(source).not.toMatch(/test\.(skip|fixme|only)|waitForTimeout|test\.setTimeout/)
      expect(source).not.toContain('DSH_HUB_E2E_HIDDEN')
    }
  })

  it('chooses flow environments before launch and preserves only the intentional version-lock restart', () => {
    expect(sources.flow).toContain('fixtureEnv: [{}, { option: true }]')
    expect(sources.flow).toContain('wrapperLauncher: [null, { option: true }]')
    expect(sources.flow).toContain('...ENV, ...fixtureEnv, ...wrappers')
    expect(sources.flow).not.toMatch(/test\.info\(\)\.title|testInfo\.title/)
    expect(sources.flow.match(/await app\.close\(\)/g)).toHaveLength(1)
    const lock = bodyOf(
      sources.flow,
      'version lock persists across restart, suppresses all checks, and unlocking does not query'
    )
    expectOrdered(lock, [
      'await app.close()',
      'launchPluginApp(DATA_DIR, ENV)',
      "'aria-pressed'",
      "await viewsFor('demo-plugin')"
    ])
  })

  it('releases preparation only after observing it, then separately observes removal before release', () => {
    const exact = bodyOf(
      sources.flow,
      'selecting a non-latest version installs it exactly and keeps disabled state'
    )
    expectOrdered(exact, [
      'await setFixtureDelay(E2E_TIMEOUT.test, E2E_TIMEOUT.test)',
      "toContainText('准备资源与核验'",
      'await setFixtureDelay(E2E_TIMEOUT.test)',
      "toContainText('移除旧版本'",
      'await setFixtureDelay(0)',
      "toEqual(['remove', 'add'])"
    ])
    expect(sources.flow).toContain("DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '0'")
    expect(sources.flow).toContain("DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0'")
    expect(sources.flow).toContain(".toBe('cancelled')")
    expect(sources.flow).toContain('expect(await readMutations(fixture.mutationLog)).toEqual([])')
    expect(sources.flow).not.toContain("DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '1500'")
    expectOrdered(sources.flow.slice(sources.flow.indexOf('for (const launcher')), [
      "await selectVersion('1.1.0')",
      'await setFixtureDelay(E2E_TIMEOUT.test)',
      "await win.getByTestId('upgrade-confirm-submit').click()",
      "toHaveText('安装精确版本'",
      "not.toHaveText('停止实例')",
      'await setFixtureDelay(0)',
      "getByTestId('upgrade-confirm-dialog')).toBeHidden",
      'await assertRuntimeUnchanged(before)'
    ])
  })

  it('does not bootstrap an unused background app and always releases before safe close', () => {
    expect(sources.background).not.toMatch(/test\.beforeAll|test\.afterAll|relaunch\(/)
    expect(sources.background.match(/await launchScenario\(/g)).toHaveLength(3)
    for (const source of Object.values(sources)) {
      expect(source).toContain("join(DATA_DIR, 'plugin-delay.json')")
      expectOrdered(source.slice(source.indexOf('test.afterEach')), [
        'await setFixtureDelay(0)',
        'finally',
        'await app?.close()',
        'expect(rendererErrors).toEqual([])'
      ])
    }
    expect(sources.background).toContain("DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0'")
    expect(sources.background).toContain("DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '0'")
  })

  it('keeps remount, mutual exclusion and cancellation guards before releasing background work', () => {
    const remount = bodyOf(
      sources.background,
      '升级开始后不可取消：只能放到后台，切走再回来仍显示升级中'
    )
    expectOrdered(remount, [
      'await setFixtureDelay(E2E_TIMEOUT.test)',
      "'移除旧版本'",
      "await win.keyboard.press('Escape')",
      "await win.getByTestId('brand').click()",
      'await openDetail(win)',
      'await setFixtureDelay(0)'
    ])
    const queued = bodyOf(
      sources.background,
      '同 profile 后台升级期间另一插件只能排队，完成后可独立打开确认框'
    )
    expectOrdered(queued, [
      'await setFixtureDelay(E2E_TIMEOUT.test)',
      "'移除旧版本'",
      "getByTestId('plugins-install-btn')).toBeDisabled()",
      "await win.getByTestId('queue-upgrade-close').click()",
      'await setFixtureDelay(0)',
      "await openUpgradeConfirmation(win, 'other-plugin')"
    ])
    expect(sources.background).toContain('await cancelPreparation.click()')
    expect(sources.background).toContain('await assertModalFocusTrap()')
    expect(sources.background).toContain('click({ trial: true })')
  })

  it('uses the minimum desktop width and keeps both themes and short-height modal coverage', () => {
    expect(sources.flow).toContain('for (const width of [900, 1100])')
    expect(sources.flow).toContain('setViewportSize({ width: 900, height: 900 })')
    expect(sources.background).toContain('{ width: 900, height: 600 }')
    expect(sources.background).toContain('{ width: 1100, height: 720 }')
    for (const source of Object.values(sources)) {
      expect(source).toContain("['light', 'dark']")
      expect(source).not.toMatch(/width: (640|760|768|800)\b/)
    }
    expect(sources.flow).toContain('const dimensions = await win.evaluate(')
    expect(sources.flow).not.toContain('const dimensions = await Promise.all(')
  })
})
