import { _electron as electron, expect, test } from '@playwright/test'
import { e2eDataDir, e2eEnv } from './data-dir'
import { buildLaunchArgs } from './launch-args'
import { chooseOption, openSelect, pickOption } from './select'
import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createTranslator } from '@shared/i18n'

/**
 * 实例详情和编辑流程的 E2E 验证：
 * - 明文连接警告显示为短标签，完整详情可悬停查看
 * - 实例创建后可编辑（编辑按钮、表单和 `instances:update` 持久化），
 *   本地实例端口可改(留空 = 自动分配)
 * 顺带产出详情页/编辑框截图(用户要求的目验材料)。
 */

const DATA_DIR = e2eDataDir('e2e-edit')
const REGISTRY_FILE = join(DATA_DIR, 'registry', 'instances.json')
const SHOT_DIR = e2eDataDir('e2e-edit-shots')

let app: ElectronApplication
let win: Page

const launchArgs = buildLaunchArgs()

test.beforeAll(async () => {
  await rm(DATA_DIR, { recursive: true, force: true })
  await mkdir(DATA_DIR, { recursive: true })
  await mkdir(SHOT_DIR, { recursive: true })
  app = await electron.launch({
    args: launchArgs,
    env: e2eEnv(DATA_DIR)
  })
  win = await app.firstWindow()

  // 播种:1 个本地实例(验证端口编辑)+ 1 个明文 http 实例(验证警告胶囊)
  const local = await win.evaluate(async () =>
    window.dshHub.instances.create({ transport: 'local', name: '可编辑本地实例', authMode: 'auto' })
  )
  expect(local.ok).toBe(true)
  const http = await win.evaluate(async () =>
    window.dshHub.instances.create({
      transport: 'http',
      name: '明文远端实例',
      authMode: 'auto',
      endpointUrl: 'http://remote.example.com/dsh/'
    })
  )
  expect(http.ok).toBe(true)
  // 直接经桥接播种时，首屏的异步列表 hydration 可能仍持有旧快照；刷新后再断言
  // 两条已落盘记录均已进入 renderer，避免把测试初始化竞态误判为工作区行为。
  await win.reload()
  await expect(win.getByTestId('instances-table')).toContainText('明文远端实例')
})

test.afterAll(async () => {
  await app.close()
})

test('明文警告显示为短标签，完整详情通过 data-tip 提供', async () => {
  // 侧栏选中 http 实例(播种的第二个)
  await win.getByTestId('instances-table').isVisible()
  await win.getByText('明文远端实例').first().click()
  // workspace-loading 仅在打开在途时渲染,是瞬态:Windows 上远端域名秒败,
  // 错误态先于可见性轮询到达,断言 loading 必然引入竞态 —— 只断言已进入工作区。
  await expect(win.getByTestId('workspace-back-btn')).toBeVisible()
  await win.getByTestId('workspace-back-btn').click()
  await expect(win.getByTestId('view-detail')).toBeVisible()
  // 端点不可达的远程实例没有已连接的工作区，详情页不提供「断开工作区」。
  await expect(win.getByTestId('disconnect-view-btn')).toHaveCount(0)
  // 实例管理只属于本机实例，HTTP 实例不渲染该小节。
  await expect(win.getByTestId('detail-instance-management')).toHaveCount(0)

  const pill = win.getByTestId('cleartext-warning')
  await expect(pill).toBeVisible()
  // 胶囊本体是短标签,不含整段长文案
  await expect(pill).toContainText('未加密')
  // 完整详情通过 data-tip 的 CSS 气泡显示，aria-label 保留读屏语义。
  const tip = await pill.getAttribute('data-tip')
  expect(tip).toContain('http://')
  expect(tip).toContain('SSH')
  expect(await pill.getAttribute('aria-label')).toBe(tip)

  // 「连接方式」「运行环境」两张事实卡放开文本选中（body 默认 user-select:none）。
  const selectable = await win.evaluate(() => {
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>('.detail-page .card.selectable')
    )
    return {
      count: cards.length,
      selects: cards.map((card) => getComputedStyle(card).userSelect)
    }
  })
  expect(selectable.count).toBe(2)
  expect(selectable.selects).toEqual(['text', 'text'])
  // 视觉取证:详情页(含胶囊 + 编辑按钮)。
  // animations:'disabled' —— CSS 动画(如 modal fade/rise)快进到终态,避免截到半透明中间帧
  await win.screenshot({
    path: join(SHOT_DIR, 'detail-cleartext-pill.png'),
    animations: 'disabled'
  })
})

test('本地实例可编辑，端口留空时回到自动分配', async () => {
  const workspaceBack = win.getByTestId('workspace-back-btn')
  if (await workspaceBack.isVisible()) await workspaceBack.click()
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('instances-table')).toBeVisible()
  await win.getByTestId('instances-table').getByText('可编辑本地实例', { exact: true }).click()
  const workspaceBackAfterSelection = win.getByTestId('workspace-back-btn')
  if (await workspaceBackAfterSelection.isVisible()) await workspaceBackAfterSelection.click()
  await expect(win.getByTestId('view-detail')).toBeVisible()

  // 编辑入口必须可用。
  await expect(win.getByTestId('edit-btn')).toBeVisible()
  await win.getByTestId('edit-btn').click()
  await expect(win.getByTestId('edit-dialog')).toBeVisible()
  // 截图时禁用动画，避免捕获到半透明的中间帧。
  await win.screenshot({ path: join(SHOT_DIR, 'edit-dialog-open.png'), animations: 'disabled' })

  // Escape 关闭编辑对话框（窗口级关闭栈，焦点无需落在对话框内）。
  await win.keyboard.press('Escape')
  await expect(win.getByTestId('edit-dialog')).toBeHidden()
  // 重新打开继续编辑流程。
  await win.getByTestId('edit-btn').click()
  await expect(win.getByTestId('edit-dialog')).toBeVisible()

  // 打开即聚焦对话框本身;Tab / Shift+Tab 只在对话框内圈闭,不落到背后的主窗口。
  await expect
    .poll(() => win.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? ''))
    .toBe('edit-dialog')
  const focusInside = (): Promise<boolean> =>
    win.evaluate(() => {
      const dialog = document.querySelector('[data-testid="edit-dialog"]')
      return dialog?.contains(document.activeElement) ?? false
    })
  for (let i = 0; i < 12; i += 1) {
    await win.keyboard.press('Tab')
    expect(await focusInside()).toBe(true)
  }
  for (let i = 0; i < 12; i += 1) {
    await win.keyboard.press('Shift+Tab')
    expect(await focusInside()).toBe(true)
  }

  // 端口字段可编辑；名称、启动命令修改，端口设为 30567。
  const portInput = win.getByTestId('edit-port')
  await expect(portInput).toBeVisible()
  await expect(win.getByTestId('edit-launcher')).toBeVisible()
  // 自动拉起/自动重启已迁到实例详情，编辑弹窗不再出现这两个开关。
  await expect(win.getByTestId('edit-autostart')).toHaveCount(0)
  await expect(win.getByTestId('edit-autorestart')).toHaveCount(0)
  await pickOption(win, 'edit-launcher', 'dush')
  await portInput.fill('30567')
  await win.getByTestId('edit-name').fill('改名后的本地实例')
  await win.getByTestId('edit-save').click()

  await expect(win.getByTestId('edit-dialog')).toBeHidden()
  // 名称出现在侧栏 + 详情标题两处 —— 取详情标题断言(strict 模式单元素)
  await expect(win.getByRole('heading', { name: '改名后的本地实例' })).toBeVisible()

  // 落盘校验:注册表文件里 name + port 都更新了
  const file = JSON.parse(await readFile(REGISTRY_FILE, 'utf8')) as {
    instances: Array<{
      name: string
      port: number | null
      launcher: string | null
    }>
  }
  const edited = file.instances.find((item) => item.name === '改名后的本地实例')
  expect(edited).toBeDefined()
  expect(edited?.port).toBe(30567)
  expect(edited?.launcher).toBe('dush')

  // 再编辑:端口清空 → null(回到自动分配)
  await win.getByTestId('edit-btn').click()
  await expect(win.getByTestId('edit-dialog')).toBeVisible()
  await win.getByTestId('edit-port').fill('')
  await win.getByTestId('edit-save').click()
  await expect(win.getByTestId('edit-dialog')).toBeHidden()
  const file2 = JSON.parse(await readFile(REGISTRY_FILE, 'utf8')) as {
    instances: Array<{ name: string; port: number | null }>
  }
  const cleared = file2.instances.find((item) => item.name === '改名后的本地实例')
  expect(cleared?.port).toBeNull()
  await win.screenshot({ path: join(SHOT_DIR, 'edit-saved.png'), animations: 'disabled' })
})

test('本机编辑对话框可切换安装镜像，保存后 settings.json 落盘', async () => {
  // 选中上个用例改过名的本机实例（编辑入口在详情页）。
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('instances-table')).toBeVisible()
  await win.getByTestId('instances-table').getByText('改名后的本地实例', { exact: true }).click()
  const workspaceBack = win.getByTestId('workspace-back-btn')
  if (await workspaceBack.isVisible()) await workspaceBack.click()
  await expect(win.getByTestId('view-detail')).toBeVisible()
  await win.getByTestId('edit-btn').click()
  const dialog = win.getByTestId('edit-dialog')
  await expect(dialog).toBeVisible()

  const registry = win.getByTestId('edit-registry')
  await expect(registry).toBeVisible()
  // 新数据目录：镜像未设置 → 跟随系统；两档预设与自定义都可选。
  await expect(registry).toHaveAttribute('data-value', 'system')
  const registryMenu = await openSelect(win, 'edit-registry')
  await expect(registryMenu).toContainText('npmmirror')
  await expect(registryMenu).toContainText('npmjs')
  await expect(registryMenu).toContainText('自定义')
  // 作用范围写明是应用级设置：用户要知道改的不是单个实例的私有字段。
  await expect(dialog).toContainText('应用级设置')

  // 自定义档只切出 URL 输入框，不改当前值。
  await chooseOption(win, 'edit-registry', 'custom')
  await expect(win.getByTestId('edit-registry-url')).toBeVisible()
  // 切到 npmjs 预设：输入框收回。
  await pickOption(win, 'edit-registry', 'https://registry.npmjs.org')
  await expect(win.getByTestId('edit-registry-url')).toHaveCount(0)

  await win.getByTestId('edit-save').click()
  await expect(dialog).toBeHidden()
  const saved = JSON.parse(await readFile(join(DATA_DIR, 'settings.json'), 'utf8')) as {
    npmRegistry: string
  }
  expect(saved.npmRegistry).toBe('https://registry.npmjs.org')

  // 重开回读：仍选中 npmjs 档；改回跟随系统后再次落盘。
  await win.getByTestId('edit-btn').click()
  await expect(win.getByTestId('edit-registry')).toHaveAttribute(
    'data-value',
    'https://registry.npmjs.org'
  )
  await pickOption(win, 'edit-registry', 'system')
  await win.getByTestId('edit-save').click()
  await expect(dialog).toBeHidden()
  const restored = JSON.parse(await readFile(join(DATA_DIR, 'settings.json'), 'utf8')) as {
    npmRegistry: string
  }
  expect(restored.npmRegistry).toBe('')
})

test('下拉菜单：浮层挂 body、键盘上下选择、Esc 只收菜单', async () => {
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('instances-table')).toBeVisible()
  await win.getByTestId('instances-table').getByText('改名后的本地实例', { exact: true }).click()
  const workspaceBack = win.getByTestId('workspace-back-btn')
  if (await workspaceBack.isVisible()) await workspaceBack.click()
  await expect(win.getByTestId('view-detail')).toBeVisible()
  await win.getByTestId('edit-btn').click()
  const dialog = win.getByTestId('edit-dialog')
  await expect(dialog).toBeVisible()

  const auth = win.getByTestId('edit-authmode')
  const menu = win.getByTestId('edit-authmode-menu')
  await auth.focus()
  await win.keyboard.press('ArrowDown')
  await expect(menu).toBeVisible()
  // 浮层直接挂 body：对话框的滚动容器裁不到它。
  expect(await menu.evaluate((element) => element.parentElement === document.body)).toBe(true)
  // 选中项由勾选图标标记，而不是系统下拉的蓝色高亮。
  await expect(menu.locator('[role="option"][aria-selected="true"]')).toContainText('自动探测')
  await expect(menu.locator('[data-value="auto"] .select-check')).toHaveCount(1)
  await win.screenshot({ path: join(SHOT_DIR, 'select-menu-open.png'), animations: 'disabled' })

  // 键盘下移一项后回车：菜单收起、值生效。
  await win.keyboard.press('ArrowDown')
  await win.keyboard.press('Enter')
  await expect(menu).toHaveCount(0)
  await expect(auth).toHaveAttribute('data-value', 'none')
  await expect(auth).toContainText('无需登录')

  // Esc 先收菜单，对话框不动；再按 Esc 才关对话框。
  await auth.click()
  await expect(menu).toBeVisible()
  await win.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await win.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('实例详情·连接方式下方的实例管理开关即时落盘', async () => {
  const t = createTranslator('zh')
  await win.getByTestId('brand').click()
  await expect(win.getByTestId('instances-table')).toBeVisible()
  await win.getByTestId('instances-table').getByText('改名后的本地实例', { exact: true }).click()
  const workspaceBack = win.getByTestId('workspace-back-btn')
  if (await workspaceBack.isVisible()) await workspaceBack.click()
  await expect(win.getByTestId('view-detail')).toBeVisible()

  const section = win.getByTestId('detail-instance-management')
  await expect(section).toBeVisible()
  await expect(section).toContainText('实例管理')

  const autoStart = win.getByTestId('detail-autostart')
  const autoRestart = win.getByTestId('detail-autorestart')
  const startRow = section.getByTestId('detail-autostart-setting')
  const restartRow = section.getByTestId('detail-autorestart-setting')
  const startHelp = startRow.locator('.info-tip-btn')
  const startTip = startRow.getByRole('tooltip')
  const restartHelp = restartRow.locator('.info-tip-btn')
  const restartTip = restartRow.getByRole('tooltip')
  await expect(autoStart).toHaveAttribute('role', 'switch')
  await expect(autoStart).toHaveAttribute('aria-checked', 'false')
  await expect(autoStart).toHaveAccessibleName(t('detail.autoStartLabel'))
  await expect(autoRestart).toHaveAttribute('aria-checked', 'false')
  await expect(autoRestart).toHaveAccessibleName(t('detail.autoRestartLabel'))
  await expect(section.locator('.hint')).toHaveCount(0)
  for (const [help, tip, labelKey, hintKey] of [
    [startHelp, startTip, 'detail.autoStartLabel', 'detail.autoStartHint'],
    [restartHelp, restartTip, 'detail.autoRestartLabel', 'detail.autoRestartHint']
  ] as const) {
    await expect(help).toHaveCount(1)
    await expect(tip).toHaveCount(1)
    await expect(help).toHaveAccessibleName(t(labelKey))
    await expect(help).toHaveAccessibleDescription(t(hintKey))
    await expect(tip).toHaveText(t(hintKey))
    const tipId = await tip.getAttribute('id')
    expect(tipId).toBeTruthy()
    await expect(help).toHaveAttribute('aria-describedby', tipId!)
  }
  await autoStart.hover()
  await expect(startTip).toHaveCSS('opacity', '0')
  await expect(restartTip).toHaveCSS('opacity', '0')
  for (const theme of ['light', 'dark'] as const) {
    await win.emulateMedia({ colorScheme: theme })
    await expect(win.locator('html')).toHaveAttribute('data-theme', theme)
    await win.setViewportSize({ width: 900, height: 900 })
    await startHelp.hover()
    await expect(startTip).toHaveCSS('opacity', '1')
    await expect(restartTip).toHaveCSS('opacity', '0')
    await restartHelp.hover()
    await expect(startTip).toHaveCSS('opacity', '0')
    await expect(restartTip).toHaveCSS('opacity', '1')
    await expect(restartTip).toContainText('上限 30s')
    const geometry = await section.evaluate((element) => {
      const rows = ['detail-autostart-setting', 'detail-autorestart-setting'].map((testId) => {
        const row = element.querySelector(`[data-testid="${testId}"]`)
        const title = row?.querySelector('.instance-setting-title')
        const label = title?.querySelector('label')
        const help = title?.querySelector('.info-tip-btn')
        const toggle = row?.querySelector('[role="switch"]')
        if (!title || !label || !help || !toggle) throw new Error(`Missing setting: ${testId}`)
        const labelBox = label.getBoundingClientRect()
        const helpBox = help.getBoundingClientRect()
        const switchBox = toggle.getBoundingClientRect()
        return {
          gap: helpBox.x - labelBox.right,
          titleGap: Number.parseFloat(getComputedStyle(title).columnGap),
          labelCenter: labelBox.y + labelBox.height / 2,
          helpCenter: helpBox.y + helpBox.height / 2,
          switchCenter: switchBox.y + switchBox.height / 2
        }
      })
      const tip = element.querySelector(
        '[data-testid="detail-autorestart-setting"] [role="tooltip"]'
      )
      if (!tip) throw new Error('Missing restart tooltip')
      const bounds = tip.getBoundingClientRect()
      return {
        rows,
        tip: { left: bounds.left, right: bounds.right, top: bounds.top },
        viewportWidth: window.innerWidth
      }
    })
    for (const row of geometry.rows) {
      expect(row.titleGap).toBe(4)
      expect(row.gap).toBe(row.titleGap)
      expect(row.helpCenter).toBe(row.labelCenter)
      expect(row.helpCenter).toBe(row.switchCenter)
    }
    expect(geometry.tip.left).toBeGreaterThanOrEqual(0)
    expect(geometry.tip.right).toBeLessThanOrEqual(geometry.viewportWidth)
    expect(geometry.tip.top).toBeGreaterThanOrEqual(0)
    await win.screenshot({ path: test.info().outputPath(`restart-${theme}.png`) })
  }
  // 说明入口与 label 独立；点击与键盘阅读都不改变任何开关。
  await startHelp.click()
  await expect(autoStart).toHaveAttribute('aria-checked', 'false')
  await expect(autoRestart).toHaveAttribute('aria-checked', 'false')
  await restartHelp.click()
  await expect(restartHelp).toBeFocused()
  await expect(autoStart).toHaveAttribute('aria-checked', 'false')
  await expect(autoRestart).toHaveAttribute('aria-checked', 'false')
  await autoStart.hover()
  await expect(restartTip).toHaveCSS('opacity', '0')

  // 从点击的说明入口出发，真实反向/正向 Tab 遍历两条说明与两个开关。
  await win.keyboard.press('Shift+Tab')
  await expect(autoStart).toBeFocused()
  await win.keyboard.press('Shift+Tab')
  await expect(startHelp).toBeFocused()
  await expect(startTip).toHaveCSS('opacity', '1')
  await win.keyboard.press('Enter')
  await win.keyboard.press('Space')
  await expect(autoStart).toHaveAttribute('aria-checked', 'false')
  await expect(autoRestart).toHaveAttribute('aria-checked', 'false')
  await win.keyboard.press('Tab')
  await expect(autoStart).toBeFocused()
  await expect(startTip).toHaveCSS('opacity', '0')
  await win.keyboard.press('Tab')
  await expect(restartHelp).toBeFocused()
  await expect(restartTip).toHaveCSS('opacity', '1')
  await win.keyboard.press('Enter')
  await win.keyboard.press('Space')
  await expect(autoStart).toHaveAttribute('aria-checked', 'false')
  await expect(autoRestart).toHaveAttribute('aria-checked', 'false')
  await win.keyboard.press('Tab')
  await expect(autoRestart).toBeFocused()
  await expect(restartTip).toHaveCSS('opacity', '0')
  await win.keyboard.press('Shift+Tab')
  await expect(restartHelp).toBeFocused()
  await expect(restartTip).toHaveCSS('opacity', '1')
  await win.keyboard.press('Tab')
  await expect(autoRestart).toBeFocused()
  await expect(restartTip).toHaveCSS('opacity', '0')
  await win.screenshot({
    path: join(SHOT_DIR, 'detail-instance-management.png'),
    animations: 'disabled'
  })

  const localRecord = async (): Promise<
    { autoStart: boolean; autoRestart: boolean } | undefined
  > => {
    const file = JSON.parse(await readFile(REGISTRY_FILE, 'utf8')) as {
      instances: Array<{ name: string; autoStart: boolean; autoRestart: boolean }>
    }
    return file.instances.find((item) => item.name === '改名后的本地实例')
  }
  expect(await localRecord()).toMatchObject({ autoStart: false, autoRestart: false })

  await autoStart.click()
  await expect(autoStart).toHaveAttribute('aria-checked', 'true')
  await expect.poll(async () => (await localRecord())?.autoStart).toBe(true)

  // 保存结束后两个开关一起解禁；两条文案也能切换，命中区不止开关胶囊。
  await expect(autoStart).toBeEnabled()
  await expect(autoRestart).toBeEnabled()
  await startRow.locator('label').click()
  await expect(autoStart).toHaveAttribute('aria-checked', 'false')
  await expect.poll(async () => (await localRecord())?.autoStart).toBe(false)
  await startRow.locator('label').click()
  await expect(autoStart).toHaveAttribute('aria-checked', 'true')
  await expect.poll(async () => (await localRecord())?.autoStart).toBe(true)
  await restartRow.locator('label').click()
  await expect(autoRestart).toHaveAttribute('aria-checked', 'true')
  await expect.poll(async () => (await localRecord())?.autoRestart).toBe(true)
  await expect(autoStart).toBeEnabled()
  await expect(autoRestart).toBeEnabled()
})
