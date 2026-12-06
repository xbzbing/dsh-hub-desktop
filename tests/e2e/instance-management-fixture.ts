import { _electron as electron, expect } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LocalInstanceSchema } from '../../src/shared/contracts'
import type { DshVersionCheck, DshVersionPhase } from '../../src/shared/contracts'
import { e2eEnv, E2E_DATA_ROOT } from './data-dir'
import { E2E_TIMEOUT } from './timeouts'

export const FIXTURE_VERSION = '0.1.7-rc.2'
export const FIXTURE_LATEST = '0.2.2-rc.2'
export const FIXTURE_COMMAND = `node "/isolated runtime/${'nested-directory/'.repeat(12)}lib/bin.js" --profile web --port 3080 --no-open`
export const FIXTURE_ERROR = `Offline fixture failure: ${'long-error-detail/'.repeat(24)}`

export interface ManagementFixtureControl {
  configure: (language: 'zh' | 'en', theme: 'light' | 'dark') => void
  selectMode: (mode: 'stopped' | 'hub' | 'path' | 'external' | 'http') => void
  setPorts: (configured: number | null, actual: number) => void
  finishCheck: (value: DshVersionCheck | string) => void
  progress: (phase: DshVersionPhase, error?: string) => void
  finishUpgrade: (error?: string) => void
  finishSave: (fail?: boolean) => void
  calls: {
    check: number
    upgrade: number
    updates: Array<Record<string, boolean>>
    openDirectory: string[]
    disconnectView: string[]
    copiedAddresses: string[]
  }
  command: string
}

/** Bridge and clipboard are simulated; DetailView, hooks, store and CSS are production modules. */
function rendererSource(): string {
  const record = LocalInstanceSchema.parse({
    id: randomUUID(),
    transport: 'local',
    name: '隔离实例 / Isolated instance',
    authMode: 'none',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    dshVersion: FIXTURE_VERSION,
    port: 3080,
    runCommand: FIXTURE_COMMAND
  })
  return [
    "import React from 'react'",
    "import { createRoot } from 'react-dom/client'",
    "import { createTranslator } from '@shared/i18n'",
    "import '@renderer/styles.css'",
    `const original = ${JSON.stringify(record)}`,
    'let record = { ...original }',
    'let source = "hub"',
    'let status = "running"',
    'let actualPort',
    'let checkResolve = null',
    'let upgradeResolve = null',
    'let saveResolve = null',
    'let savePatch = null',
    'const listeners = new Set()',
    'const calls = { check: 0, upgrade: 0, updates: [], openDirectory: [], disconnectView: [], copiedAddresses: [] }',
    'Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => { calls.copiedAddresses.push(text) } } })',
    'const ok = value => ({ ok: true, value })',
    'const summary = () => ({ ...record, address: "127.0.0.1:3080", runtimeStatus: status, localHome: "/isolated/" + "long-path/".repeat(24) })',
    'window.dshHub = {',
    '  instances: {',
    '    get: async () => ok(record), list: async () => ok([summary()]),',
    '    openDirectory: async id => { calls.openDirectory.push(id); return ok(null) },',
    '    update: async (_id, patch) => { calls.updates.push(patch); savePatch = patch; return new Promise(resolve => { saveResolve = resolve }) }',
    '  },',
    '  runtime: {',
    '    hideView: async () => ok(null), scanExternal: async () => ok([]),',
    '    disconnectView: async id => { calls.disconnectView.push(id); return ok(null) },',
    '    checkDshVersion: async () => { calls.check++; return new Promise(resolve => { checkResolve = resolve }) },',
    '    upgradeDshVersion: async () => { calls.upgrade++; return new Promise(resolve => { upgradeResolve = resolve }) }',
    '  },',
    '  plugin: {',
    '    list: async () => ok([]), operations: async () => ok([]),',
    '    checkState: async () => ok({ checks: {}, lastCheckedAt: null, autoDisabled: [], versionLocks: {} })',
    '  },',
    '  onVersionProgress: listener => { listeners.add(listener); return () => listeners.delete(listener) }',
    '}',
    "const { useAppStore } = await import('@renderer/store')",
    "const { default: DetailView } = await import('@renderer/components/DetailView')",
    'const refresh = () => useAppStore.setState({',
    '  loaded: true, selection: record.id, records: { [record.id]: record }, instances: [summary()],',
    '  statuses: { [record.id]: { id: record.id, status, port: actualPort, runtimeSource: source, version: record.dshVersion, at: original.updatedAt } },',
    '  workspaceConnected: { [record.id]: status === "running" }, authPhases: { [record.id]: "disconnected" }',
    '})',
    'window.managementFixture = {',
    '  calls, command: original.runCommand,',
    '  configure: (language, theme) => { document.documentElement.dataset.theme = theme; useAppStore.setState({ language, theme, t: createTranslator(language) }) },',
    '  selectMode: mode => {',
    '    record = mode === "http" ? { ...original, id: crypto.randomUUID(), transport: "http", endpointUrl: "https://example.invalid/dsh" } : { ...original, id: crypto.randomUUID() };',
    '    source = ["external", "path"].includes(mode) ? mode : "hub";',
    '    status = mode === "stopped" ? "stopped" : "running";',
    '    actualPort = undefined;',
    '    refresh()',
    '  },',
    '  setPorts: (configured, actual) => { record = { ...record, port: configured }; actualPort = actual; refresh() },',
    '  finishCheck: value => { if (!checkResolve) throw new Error("No pending check"); const finish = checkResolve; checkResolve = null; finish(typeof value === "string" ? { ok: false, code: "io-error", message: value } : ok(value)) },',
    '  finishUpgrade: error => { if (!upgradeResolve) throw new Error("No pending upgrade"); const finish = upgradeResolve; upgradeResolve = null; finish(error ? { ok: false, code: "io-error", message: error } : ok(null)) },',
    '  progress: (phase, error) => {',
    `    if (phase === "done") { record = { ...record, dshVersion: ${JSON.stringify(FIXTURE_LATEST)} }; refresh() }`,
    `    const event = { instanceId: record.id, phase, error, version: ${JSON.stringify(FIXTURE_LATEST)}, detail: "fixture-stage-output", at: original.updatedAt };`,
    '    for (const listener of listeners) listener(event)',
    '  },',
    '  finishSave: fail => {',
    '    if (!saveResolve) throw new Error("No pending save");',
    '    const finish = saveResolve; saveResolve = null;',
    '    if (!fail) record = { ...record, ...savePatch };',
    '    finish(fail ? { ok: false, code: "io-error", message: "fixture-save-failure" } : ok(record))',
    '  }',
    '}',
    'refresh()',
    'window.managementFixture.configure("zh", "light")',
    'createRoot(document.getElementById("root")).render(<main className="content-scroll"><DetailView /></main>)'
  ].join('\n')
}

/** Build an isolated bundle, never replacing out/ or exposing a production test entry point. */
export async function buildManagementFixture(dataDir: string): Promise<string> {
  const target = resolve(dataDir)
  if (dirname(target) !== E2E_DATA_ROOT || !target.split(/[\\/]/).at(-1)?.startsWith('e2e-')) {
    throw new Error('Refuse cleanup outside isolated E2E data root')
  }
  await rm(target, { recursive: true, force: true })
  const root = join(target, 'renderer-fixture')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'entry.tsx'), rendererSource())
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data:"></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>'
  )
  const { build } = await import('vite')
  const { default: react } = await import('@vitejs/plugin-react')
  await build({
    configFile: false,
    root,
    base: './',
    plugins: [react()],
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    build: { outDir: join(root, 'dist'), target: 'esnext', emptyOutDir: true },
    logLevel: 'warn'
  })
  const main = join(target, 'fixture-main.cjs')
  await writeFile(
    main,
    [
      "const { app, BrowserWindow, session } = require('electron')",
      "app.setPath('userData', process.env.DSH_HUB_DATA_DIR)",
      'app.whenReady().then(async () => {',
      '  const hidden = process.env.DSH_HUB_E2E_HIDDEN === "1"',
      '  if (hidden) app.dock?.hide()',
      "  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }))",
      '  const window = new BrowserWindow({ show: false, width: 1280, height: 960, minWidth: 900, minHeight: 600, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: !hidden } })',
      '  window.setMenuBarVisibility(false)',
      '  window.autoHideMenuBar = true',
      `  await window.loadFile(${JSON.stringify(join(root, 'dist', 'index.html'))})`,
      '  if (!hidden) window.show()',
      '})',
      "app.on('window-all-closed', () => app.quit())"
    ].join('\n')
  )
  return main
}

export async function launchManagementFixture(
  dataDir: string,
  main: string
): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    args: [main, ...(process.env.CI ? ['--no-sandbox'] : [])],
    env: e2eEnv(dataDir)
  })
  const win = await app.firstWindow()
  await expect(win.getByTestId('runtime-card')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  return { app, win }
}

export async function fixtureAction<
  K extends Exclude<keyof ManagementFixtureControl, 'calls' | 'command'>
>(win: Page, method: K, args: Parameters<ManagementFixtureControl[K]>): Promise<void> {
  await win.evaluate(
    ({ method, args }) => {
      const fixture = (window as unknown as { managementFixture: ManagementFixtureControl })
        .managementFixture
      // The method name and arguments are data, not evaluated JavaScript; CSP stays enforced.
      const action = fixture[method] as (...args: unknown[]) => void
      action(...args)
    },
    { method, args }
  )
}
