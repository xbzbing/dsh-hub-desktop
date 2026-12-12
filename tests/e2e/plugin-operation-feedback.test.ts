import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('./plugin-operation-feedback.spec.ts', import.meta.url), 'utf8')
const file = ts.createSourceFile('feedback.spec.ts', source, ts.ScriptTarget.Latest, true)
const bodies = new Map<string, string>()

function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name && node.body) {
    bodies.set(node.name.text, node.body.getText(file))
  }
  if (ts.isCallExpression(node) && node.expression.getText(file) === 'test') {
    const [name, callback] = node.arguments
    if (name && callback && ts.isArrowFunction(callback)) {
      bodies.set(name.getText(file), callback.body.getText(file))
    }
  }
  ts.forEachChild(node, collect)
}
collect(file)

function body(prefix: string): string {
  const entry = [...bodies].find(([name]) => name.includes(prefix))
  expect(entry, `Missing feedback case or helper: ${prefix}`).toBeDefined()
  return entry![1]
}

function expectSingleBarrier(text: string): void {
  expect(text.match(/await holdPreparation\(\)/g)).toHaveLength(1)
  expect(text.match(/await releasePreparation\(\)/g)).toHaveLength(1)
  expect(text).not.toContain('setPreparationDelay(')
}

/** 检查同一用例内的先后关系，防止把放行移到恢复/日志/并发断言之前。 */
function expectInOrder(text: string, fragments: string[]): void {
  const normalized = text.replace(/\s+/g, ' ')
  let cursor = 0
  for (const fragment of fragments) {
    const expected = fragment.replace(/\s+/g, ' ')
    const index = normalized.indexOf(expected, cursor)
    expect(index, `Missing or out-of-order feedback assertion: ${expected}`).toBeGreaterThanOrEqual(
      cursor
    )
    cursor = index + expected.length
  }
}

describe('plugin operation feedback 的受控屏障与覆盖契约', () => {
  it('只在隔离目录内控制准备屏障，变更阶段为零延迟且不扩大预算', () => {
    expect(source).toContain("e2eDataDir('e2e-plugin-operation-feedback')")
    expect(source).toContain("DSH_E2E_PLUGIN_PREPARE_DELAY_MS: '0'")
    expect(source).toContain("DSH_E2E_PLUGIN_MUTATION_DELAY_MS: '0'")
    expectInOrder(body('setPreparationDelay'), [
      "join(DATA_DIR, 'plugin-delay.json')",
      'JSON.stringify({ prepare, mutation: 0 })'
    ])
    expect(body('holdPreparation')).toContain('await setPreparationDelay(E2E_TIMEOUT.test)')
    expect(body('releasePreparation')).toContain('await setPreparationDelay(0)')
    expectInOrder(source, [
      'fixture = await seedPluginFixture(DATA_DIR)',
      'await releasePreparation()',
      'await launch()'
    ])
    expect(source).not.toMatch(/waitForTimeout|setTimeout|test\.(?:skip|fixme|slow)|retries\s*:/)
  })

  it('前台安装保持准备态弹窗与按钮锁定，确认尚无变更后才放行', () => {
    expectSingleBarrier(body('foreground installation'))
    expectInOrder(body('foreground installation'), [
      'await holdPreparation()',
      "await win.getByTestId('install-plugin-submit').click()",
      'await expect(dialog).toBeVisible()',
      "await expect(dialog.getByTestId('plugin-operation-panel')).toContainText('准备资源与核验')",
      "await expect(win.getByTestId('install-plugin-submit')).toBeDisabled()",
      'expect(await errorToasts()).toEqual([])',
      'expect(await readMutations(fixture.mutationLog)).toEqual([])',
      'await releasePreparation()',
      "await expect(win.getByTestId('install-plugin-error')).toContainText('已恢复旧版本'",
      "await expect(win.getByTestId('detail-logbar-body')).toContainText('插件安装失败')",
      'expect(await errorToasts()).toEqual([])',
      'await expect(listPanels()).toHaveCount(0)',
      'await win.reload()',
      "await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')",
      'expect(await errorToasts()).toEqual([])',
      "await expect(win.getByTestId('detail-logbar-body')).not.toContainText('插件安装失败')"
    ])
  })

  it('两种恢复均在所有准备态、日志唯一性及并发锁定断言之后放行', () => {
    expect(source).toContain("['renderer reload', 'page remount'] as const")
    expectSingleBarrier(body('in-flight'))
    // 准备阶段合法出现「相位行」与「相位 + 详情行」，唯一性按去掉时间戳的消息文本校验。
    const dedupe = body('expectPrepareLogNotAccumulated')
    expect(dedupe).toContain(".filter({ hasText: 'demo-plugin@1.2.0 · 准备资源与核验' })")
    expect(dedupe).toContain('allInnerTexts()')
    expect(dedupe).toContain('new Set(messages).size === messages.length')
    expect(dedupe).toContain('line.replace(/^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\s+/,')
    expectInOrder(body('in-flight'), [
      'await holdPreparation()',
      "await win.getByTestId('upgrade-confirm-submit').click()",
      ").toContainText('准备资源与核验')",
      "await win.getByTestId('upgrade-confirm-background').click()",
      "expect(operation?.phase).toBe('preparing')",
      "await expect(logPanel().locator('.num')).toHaveCount(0)",
      'await expect(logPanel()).not.toContainText(operationId)',
      "if (recovery === 'renderer reload') await win.reload()",
      "await win.getByTestId('brand').click()",
      'await openDetail(win)',
      "await expect(logPanel()).toContainText('demo-plugin@1.2.0 · 准备资源与核验')",
      'await expect(logPanel()).not.toContainText(operationId)',
      "await expect(fullPanel.locator('.num')).toHaveText(operationId)",
      'if (operation!.detail) await expect(fullPanel).toContainText(operation!.detail)',
      'await expectPrepareLogNotAccumulated()',
      "await expect(win.getByTestId('log-more')).toBeHidden()",
      "await expect(win.getByTestId('plugins-install-btn')).toBeDisabled()",
      'expect(await readMutations(fixture.mutationLog)).toEqual([])',
      'await releasePreparation()',
      "await expect.poll(errorToasts).toEqual([expect.stringContaining('已恢复旧版本')])",
      'await expect(listPanels()).toHaveCount(0)',
      'await expect(logPanel()).toHaveCount(0)',
      "await expect(win.getByTestId('plugins-install-btn')).toBeEnabled()",
      ".filter({ hasText: '升级失败' }) ).toHaveCount(1)",
      'await expectPrepareLogNotAccumulated()',
      "expect(await errorToasts()).toEqual([expect.stringContaining('已恢复旧版本')])",
      "expect((await readMutations(fixture.mutationLog)).map((mutation) => mutation.cmd)).toEqual([ 'remove', 'add', 'add' ])",
      'await win.reload()',
      "await expect(win.getByTestId('plugin-row-demo-plugin')).toContainText('1.0.0')",
      'expect(await errorToasts()).toEqual([])',
      "await expect(win.getByTestId('detail-logbar-body')).not.toContainText('升级失败')"
    ])
  })

  it('重启仍验证三种操作的持久恢复且后续刷新与重启不再重复报错', () => {
    expectInOrder(body('application restart'), [
      'await app.close()',
      "(['install', 'upgrade', 'remove'] as const).map(",
      'await writeFile(join(operationsDir, `${instanceId}.json`), JSON.stringify(interrupted)',
      'await launch()',
      "expect.stringContaining('安装失败：上次操作被中断')",
      "expect.stringContaining('升级失败：上次操作被中断')",
      "expect.stringContaining('卸载失败：上次操作被中断')",
      "interrupted.map((snapshot) => [snapshot.operationId, 'error'])",
      ".filter({ hasText: '上次操作被中断' }) ).toHaveCount(3)",
      'expect(await readMutations(fixture.mutationLog)).toEqual([])',
      'await win.reload()',
      'expect(await errorToasts()).toEqual([])',
      'await app.close()',
      'await launch()',
      'expect(await errorToasts()).toEqual([])',
      "await expect(win.getByTestId('detail-logbar-body')).not.toContainText('上次操作被中断')"
    ])
  })

  it('守卫拒绝提前或额外放行以及未先建立屏障', () => {
    const original = body('in-flight')
    const earlyRelease = original
      .replace('await releasePreparation()', '')
      .replace('await holdPreparation()', 'await holdPreparation(); await releasePreparation()')
    expect(() =>
      expectInOrder(earlyRelease, [
        "await expect(win.getByTestId('plugins-install-btn')).toBeDisabled()",
        'await releasePreparation()'
      ])
    ).toThrow()
    expect(() => expectSingleBarrier(`${original}; await releasePreparation()`)).toThrow()
    expect(() => expectSingleBarrier(original.replace('await holdPreparation()', ''))).toThrow()
  })
})
