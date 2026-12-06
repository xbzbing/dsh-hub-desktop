import { defineConfig } from '@playwright/test'
import { E2E_TIMEOUT } from './tests/e2e/timeouts'

// 测试语言默认钉在中文:经各用例 `...process.env` 进入 Electron 启动环境,
// 界面与工作区文案断言不随宿主系统语言漂移;显式传入同名变量仍可覆盖。
process.env['DSH_HUB_E2E_LOCALE'] ??= 'zh-CN'

// E2E 必须自洽：main/preload 一律来自 out/，若 renderer 被 ELECTRON_RENDERER_URL 指到本机
// 正在跑的 `pnpm dev` 开发服务器，就会「新 renderer + 旧 main」混用，得到与代码无关的失败。
// 统一清掉该变量，让 renderer 也从 out/ 加载（globalSetup 已先构建一次）。
delete process.env['ELECTRON_RENDERER_URL']

/**
 * 并行度：每个 spec 自己启动一个应用实例，数据目录按 spec 隔离（`DSH_HUB_DATA_DIR`），
 * 单实例锁也落在各自的数据目录上，因此可以跨 spec 并行；单文件内的用例仍串行。
 * 4 个 worker 实测把全量从 ~2m54s 压到 ~1m20s，再往上会因 CPU 争抢变慢。
 * CI 的 Linux 只在 xvfb 单屏下跑，仍按串行执行（见 .github/workflows/ci.yml）。
 */
const WORKERS = Number.parseInt(process.env['DSH_HUB_E2E_WORKERS'] ?? '4', 10)

export default defineConfig({
  testDir: 'tests/e2e',
  // 只收 `*.spec.ts`：同目录下还有 Vitest 的守卫用例（`data-dir.test.ts`），
  // 默认 testMatch 会把 `*.test.ts` 一并收集，用 Playwright 的 CJS 加载器跑 Vitest 导入会直接失败。
  testMatch: '**/*.spec.ts',
  globalSetup: './tests/e2e/global-setup.ts',
  // 单例上限只是活性兜底：本机同时跑着常驻应用或别的 agent 的构建时，用例会慢数倍。
  // 性能断言另有显式预算（见 perf.spec），不随这里放大。
  timeout: E2E_TIMEOUT.test,
  expect: { timeout: E2E_TIMEOUT.expect },
  retries: 0,
  workers: Number.isFinite(WORKERS) && WORKERS > 0 ? WORKERS : 4,
  reporter: [
    ['list', { printFailuresInline: true }],
    ['json', { outputFile: 'test-results/e2e-results.json' }],
    ['perfetto', { outputFile: 'test-results/e2e-timeline.json.gz' }]
  ],
  use: {
    // 点击/填表默认 30s 就要等到元素可交互；繁忙机器上「列表行还没渲染出来」会先撞这个上限，
    // 报出的却不是断言失败而是 click 超时。让它与子进程操作共用同一个活性上限。
    actionTimeout: E2E_TIMEOUT.operation,
    trace: 'retain-on-failure'
  }
})
