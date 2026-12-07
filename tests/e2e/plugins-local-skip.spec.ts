import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { e2eDataDir } from './data-dir'
import {
  LOCAL_PLUGIN_VERSION,
  launchPluginApp,
  openDetail,
  seedInstance,
  seedPluginFixture
} from './plugins-fixture'
import { E2E_TIMEOUT } from './timeouts'

/**
 * 本地/GitHub 安装的插件不参与 npm 更新检查：来源状态块明确原因，批量检查跳过。
 *
 * 假 dsh 的本地插件在 list 里报 `file:` 安装说明，真实版本来自本地包清单。
 */
const DATA_DIR = e2eDataDir('e2e-plugins-local-skip')

let app: ElectronApplication
let win: Page

test.beforeAll(async () => {
  await seedPluginFixture(DATA_DIR)
  const launched = await launchPluginApp(DATA_DIR, { DSH_E2E_PLUGIN_LOCAL: '1' })
  app = launched.app
  win = launched.win
  await seedInstance(win, DATA_DIR)
})

test.afterAll(async () => {
  await app.close()
  await rm(DATA_DIR, { recursive: true, force: true })
})

test('本地安装的插件：来源状态块说明原因，批量检查明确跳过', async () => {
  await openDetail(win)

  const row = win.getByTestId('plugin-row-local-plugin')
  await expect(row).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  // 版本取本地 package.json，不把 file: 安装说明当版本展示。
  await expect(row).toContainText(LOCAL_PLUGIN_VERSION)

  // 详情显示本地安装目录与工作树的 GitHub 仓库地址；未确认发布到 npm 时不显示 npm 地址。
  await win.getByTestId('plugin-expand-local-plugin').click()
  const detail = win.getByTestId('plugin-detail-local-plugin')
  await expect(detail.getByTestId('plugin-install-dir-local-plugin')).toContainText(
    join(DATA_DIR, 'fake-plugin-local')
  )
  await expect(detail.getByTestId('plugin-github-link-local-plugin')).toHaveText(
    'https://github.com/demo/local-plugin-git'
  )
  await expect(detail.getByTestId('plugin-npm-link-local-plugin')).toHaveCount(0)
  // 本地插件不可检查 npm 更新，不展示「点检查升级获取」的发布时间占位。
  await expect(detail).not.toContainText('点检查升级获取')

  const check = win.getByTestId('plugin-check-local-plugin')
  await expect(check).toHaveCount(0)
  await expect(win.getByTestId('plugin-source-state-local-plugin')).toHaveText('本地维护')

  // 一键检查：npm 插件被检查（出现升级按钮），本地插件被跳过、不产生任何检查结论。
  await win.getByTestId('plugins-check-all-btn').click()
  await expect(win.getByTestId('plugin-upgrade-demo-plugin')).toBeVisible({ timeout: 30_000 })
  await expect(win.getByTestId(`plugin-uptodate-local-plugin`)).toHaveCount(0)
  await expect(win.getByTestId(`plugin-check-error-local-plugin`)).toHaveCount(0)
  // 检查结论只走右下角 toast 与底部信息栏，插件卡里不再渲染日志行。
  await expect(win.getByTestId('plugins-batch-summary')).toHaveCount(0)
  await expect(win.getByTestId('toast').filter({ hasText: '检查完成' })).toContainText(
    '来源不支持 1'
  )
  await expect(check).toHaveCount(0)
})
