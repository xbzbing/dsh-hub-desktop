/**
 * 插件相关 E2E 的共享装置。
 *
 * CLI 目录、官方 operations 接口、合法 npm 包体和 profile 播种共用一个隔离数据根。
 * 假 dsh 采用 pnpm 隔离布局：公开入口是指向 `.pnpm` store 的目录链接，真实包与官方
 * operations 依赖只在 store 内可解析。
 *
 * 每个 spec 仍各自持有 `hub-data/e2e-*` 数据目录与一次应用启动，因此可以跨文件并行。
 */
import { expect, _electron as electron } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, dirname, resolve, sep } from 'node:path'
import { e2eEnv } from './data-dir'
import { buildLaunchArgs } from './launch-args'
import { securityReportEnv } from './security-report'
import {
  pluginArtifactBytes,
  pluginArtifactIntegrity,
  seedPluginArtifacts
} from './plugins-artifacts-fixture'
import { pluginLiveHttpFixture } from './plugin-live-http-fixture'
import {
  directoryLinkType,
  seedIsolatedRuntimeFixture,
  seedNativePnpmProfileFixture
} from './installed-runtime-fixture'
import { E2E_TIMEOUT } from './timeouts'

/** 播种实例固定使用的 dsh 版本：`resolveDshEntry` 因此命中隔离目录里的假 bin.js。 */
export const VERSION = '0.1.7-rc.2'

/** 假插件已装版本与它在假 registry 里的发布时间（view 的 time 映射中已装版本那一项）。 */
export const INSTALLED_VERSION = '1.0.0'
export const INSTALLED_PUBLISHED_AT = '2026-09-20T02:30:00.000Z'

/**
 * 假 registry 的候选版本：故意不按版本序排列（`1.0.10` 在 `1.0.9` 前），
 * 且 dist-tag `latest` 停在已装版本（滞后）——解析必须取「最大稳定版」而不是末位或 dist-tag。
 */
export const LATEST_VERSION = '1.1.0'
export const FAKE_VERSIONS = ['1.0.0', '1.0.10', '1.0.9', LATEST_VERSION]

/** 本地 file: 安装插件的真实版本（取自它的本地 package.json，不是列表里的 file: 说明）。 */
export const LOCAL_PLUGIN_VERSION = '0.1.99'

/** 假 dsh 记录的 add/remove 调用。 */
export interface FakeMutation {
  cmd: string
  args: string[]
}

/** 数据目录内的假包、插桩与环境文件路径。 */
export interface PluginFixture {
  dataDir: string
  /** 假 dsh 的 add/remove 插桩：每次变更追加一行 JSON。 */
  mutationLog: string
  /** 假 dsh 公开入口目录（<dataDir>/runtimes/dsh-<version>/node_modules/@deepseek-ai/dsh/lib，链接到 store）。 */
  entryDir: string
}

/**
 * 假 dsh 入口：只认 `plugin --profile <p> <sub> ...`。
 * - list --json：读取隔离 profile 已装身份，DSH_E2E_PLUGIN_SECOND=1 时显示第二个 npm 插件；
 * - view ... --json：版本信息（versions 故意乱序且 dist-tag 滞后，用于验证解析不取末位、
 *   也不盲信 dist-tag）；`DSH_E2E_PLUGIN_INCOMPAT=1` 时返回不兼容 peer；
 * - 带 --port 启动本机官方 HTTP RPC fixture，由真实子进程与运行回执验证不停机。
 */
function fakeBin(dataDir: string): string {
  return `
const fs = require('fs')
const path = require('path')
const args = process.argv.slice(2)
const i = args.indexOf('plugin')
if (i === -1) {
  const portIndex = args.indexOf('--port')
  if (portIndex < 0) process.exit(0)
   ${pluginLiveHttpFixture(dataDir, FAKE_PLUGIN_MANIFEST)}
} else {
const rest = args.slice(i + 1)
// 跳过 --profile <name>
let sub = rest
const p = rest.indexOf('--profile')
if (p !== -1) sub = rest.slice(0, p).concat(rest.slice(p + 2))
const cmd = sub[0]
const profileDir = path.join(process.env.DSH_HOME || ${JSON.stringify(dataDir)}, 'profiles', p !== -1 ? rest[p + 1] : 'web')
let installed = null
try { installed = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')).dependencies || {} } catch {}
if (cmd === 'list') {
  const deps = {
    'demo-plugin': {
      from: 'demo-plugin',
      version: ${JSON.stringify(INSTALLED_VERSION)},
      resolved: 'https://registry.npmjs.org/demo-plugin/-/demo-plugin-1.0.0.tgz',
      path: ${JSON.stringify(join(dataDir, 'fake-plugin'))}
    }
  }
  if (process.env.DSH_E2E_PLUGIN_SECOND === '1') {
    deps['other-plugin'] = {
      from: 'other-plugin',
      version: ${JSON.stringify(INSTALLED_VERSION)},
      resolved: 'https://registry.npmjs.org/other-plugin/-/other-plugin-1.0.0.tgz',
      path: ${JSON.stringify(join(dataDir, 'fake-plugin-2'))}
    }
  }
   for (const name of Object.keys(deps)) {
    if (installed && !installed[name]) { delete deps[name]; continue }
    const dir = path.join(profileDir, 'node_modules', name)
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      deps[name].version = manifest.version
      deps[name].path = dir
      deps[name].resolved = 'https://registry.npmjs.org/' + name + '/-/' + name + '-' + manifest.version + '.tgz'
     } catch {}
   }
   for (const name of Object.keys(installed || {})) {
     if (deps[name] || (name === 'other-plugin' && process.env.DSH_E2E_PLUGIN_SECOND !== '1')) continue
     const dir = path.join(profileDir, 'node_modules', name)
     try {
       const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
       if (manifest.name !== name || !manifest.dsh?.bundle) continue
       deps[name] = { from: name, version: manifest.version, path: dir,
         resolved: 'https://registry.npmjs.org/' + name + '/-/' + name + '-' + manifest.version + '.tgz' }
     } catch {}
   }
  // 本地 file: 安装的插件：列表里的 version 是安装说明，真实版本在本地清单里。
  if (process.env.DSH_E2E_PLUGIN_LOCAL === '1') {
    deps['local-plugin'] = {
      from: 'local-plugin',
      version: ${JSON.stringify(`file:${join(dataDir, 'fake-plugin-local')}`)},
      path: ${JSON.stringify(join(dataDir, 'fake-plugin-local'))}
    }
  }
  process.stdout.write(JSON.stringify([{ name: 'dsh-profile-web', dependencies: deps }]))
  process.exit(0)
}
if (cmd === 'view') {
  try { fs.appendFileSync(${JSON.stringify(join(dataDir, 'plugin-views.jsonl'))}, JSON.stringify({ args: sub.slice(1) }) + '\\n') } catch {}
  // 可选延迟：用于验证「批量检查期间单行检查按钮锁定」。
  const delay = Number(process.env.DSH_E2E_PLUGIN_VIEW_DELAY_MS || '0')
  if (delay > 0) { const until = Date.now() + delay; while (Date.now() < until) {} }
  const incompat = process.env.DSH_E2E_PLUGIN_INCOMPAT === '1'
  const requested = sub[1] || 'demo-plugin'
  const at = requested.lastIndexOf('@')
  const name = at > 0 ? requested.slice(0, at) : requested
  const version = at > 0 ? requested.slice(at + 1) : ${JSON.stringify(LATEST_VERSION)}
   const versions = process.env.DSH_E2E_PLUGIN_NO_UPDATE === name
     ? [${JSON.stringify(INSTALLED_VERSION)}]
     : process.env.DSH_E2E_PLUGIN_VERSION_CATALOG === '1' && name !== 'new-plugin' ? ['1.0.0', '1.1.0', '1.2.0', '1.3.0-rc.1'] : ${JSON.stringify(FAKE_VERSIONS)}
  process.stdout.write(JSON.stringify({
    name,
    version,
    versions,
    'dist-tags': { latest: ${JSON.stringify(INSTALLED_VERSION)} },
    peerDependencies: { '@deepseek-ai/dsh': incompat ? '>=0.2.0' : '>=0.1.7-rc.2' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    repository: { type: 'git', url: 'git+https://github.com/demo/demo-plugin.git' },
    time: { ${JSON.stringify(INSTALLED_VERSION)}: ${JSON.stringify(INSTALLED_PUBLISHED_AT)}, ${JSON.stringify(LATEST_VERSION)}: '2026-09-28T11:16:59.586Z' }
  }))
  process.exit(0)
}
if (cmd === 'add' || cmd === 'remove') {
  // 可选延迟：用于验证「升级开始后不可取消、可放到后台」的可观察窗口；日志在延迟后写，
  // 读到记录即代表这次改动已完成。
  const delay = Number(process.env.DSH_E2E_PLUGIN_MUTATION_DELAY_MS || '0')
  if (delay > 0) { const until = Date.now() + delay; while (Date.now() < until) {} }
  const log = process.env.DSH_E2E_PLUGIN_ADD_LOG
  if (log) {
    try { fs.appendFileSync(log, JSON.stringify({ cmd: cmd, args: sub.slice(1) }) + '\\n') } catch (error) {}
  }
  process.stdout.write('ok')
  process.exit(0)
}
process.exit(0)
}
`
}

function fakeManagedOperations(dataDir: string): string {
  return [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    `const root = ${JSON.stringify(resolve(dataDir))}`,
    `const manifestBase = ${JSON.stringify(FAKE_PLUGIN_MANIFEST)}`,
    'export async function runPluginCommand(context, args, options = {}) {',
    '  const dir = path.resolve(context.dir)',
    "  if (!dir.startsWith(root + path.sep)) throw new Error('Refuse fixture command outside isolated root')",
    '  const command = args[0]',
    `  fs.appendFileSync(${JSON.stringify(join(dataDir, 'plugin-managed.jsonl'))}, JSON.stringify({ command, args }) + String.fromCharCode(10))`,
    "  const result = { exitCode: 0, output: 'fixture completed', truncated: false, logPath: path.join(dir, 'fixture-operation.log') }",
    '  let delay = 0',
    "  const delayKey = command === 'store' ? 'prepare' : 'mutation'",
    "  const delayEnv = process.env[command === 'store' ? 'DSH_E2E_PLUGIN_PREPARE_DELAY_MS' : 'DSH_E2E_PLUGIN_MUTATION_DELAY_MS']",
    '  let controlled = false',
    `  try { const control = JSON.parse(fs.readFileSync(${JSON.stringify(join(dataDir, 'plugin-delay.json'))}, 'utf8')); if (Object.hasOwn(control, delayKey)) { delay = Number(control[delayKey]) || 0; controlled = true } } catch {}`,
    '  if (!controlled) delay = Number(delayEnv || 0)',
    // 延迟可被控制文件实时解除（改成 0 即结束），让用例从「准备中」这个稳定状态起步。
    "  if (delay && !options.signal?.aborted) await new Promise(resolve => { let timer; let poll; let done = false; const finish = () => { if (done) return; done = true; clearTimeout(timer); clearInterval(poll); options.signal?.removeEventListener('abort', finish); resolve() }; timer = setTimeout(finish, delay); poll = setInterval(() => { let current = delay; try { const control = JSON.parse(fs.readFileSync(" +
      JSON.stringify(join(dataDir, 'plugin-delay.json')) +
      ", 'utf8')); if (Object.hasOwn(control, delayKey)) current = Number(control[delayKey]) || 0 } catch {} if (!current) finish() }, 100); options.signal?.addEventListener('abort', finish, { once: true }); if (options.signal?.aborted) finish() })",
    "  if (options.signal?.aborted) return { ...result, exitCode: 130, output: 'Fixture command cancelled' }",
    "  if (command === 'store') return result",
    "  if (command !== 'add' && command !== 'remove') throw new Error('Unsupported fixture package command')",
    '  const spec = args[1]',
    "  const at = spec.lastIndexOf('@')",
    '  const name = at > 0 ? spec.slice(0, at) : spec',
    "  const version = at > 0 ? spec.slice(at + 1) : '1.1.0'",
    "  const packageFile = path.join(dir, 'package.json')",
    "  const profile = JSON.parse(fs.readFileSync(packageFile, 'utf8'))",
    "  const target = path.resolve(dir, 'node_modules', name)",
    "  if (!target.startsWith(dir + path.sep)) throw new Error('Refuse unsafe fixture package path')",
    "  const registry = args.find(arg => arg.startsWith('--registry='))?.slice('--registry='.length)",
    "  const logArgs = args.slice(1).filter(arg => !arg.startsWith('--registry='))",
    "  if (registry) logArgs.push('--registry', registry)",
    '  if (process.env.DSH_E2E_PLUGIN_ADD_LOG) fs.appendFileSync(process.env.DSH_E2E_PLUGIN_ADD_LOG, JSON.stringify({ cmd: command, args: logArgs }) + String.fromCharCode(10))',
    "  if (command === 'add' && process.env.DSH_E2E_PLUGIN_FAIL_VERSION === version) return { ...result, exitCode: 1, output: 'Fixture installation failure' }",
    '  profile.dependencies ||= {}',
    "  if (command === 'remove') { delete profile.dependencies[name]; fs.rmSync(target, { recursive: true, force: true }) }",
    "  else { profile.dependencies[name] = version; fs.mkdirSync(target, { recursive: true }); fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ ...manifestBase, name, version })) }",
    '  fs.writeFileSync(packageFile, JSON.stringify(profile))',
    '  return result',
    '}'
  ].join('\n')
}

/**
 * 为自定义 fake CLI 提供同一套隔离的官方 service 接口与资源地图。
 *
 * 传入 `isolated` 时，官方 operations 包播种在私有 `.pnpm` store，并从 dsh 真实包目录的
 * 同级作用域链接过去；否则直接播种在扁平入口的同级作用域，供仍使用扁平布局的夹具调用。
 */
export async function seedManagedPluginFixture(
  dataDir: string,
  entryDir: string,
  isolated?: { packageDir: string; storeDir: string }
): Promise<void> {
  const operationsDir = isolated
    ? join(
        isolated.storeDir,
        `@deepseek-ai+dsh-plugin-manager@${VERSION}`,
        'node_modules',
        '@deepseek-ai',
        'dsh-plugin-manager'
      )
    : join(dirname(dirname(entryDir)), 'dsh-plugin-manager')
  await mkdir(operationsDir, { recursive: true })
  await writeFile(
    join(operationsDir, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-plugin-manager',
      type: 'module',
      exports: { './operations': './operations.mjs' }
    })
  )
  await writeFile(join(operationsDir, 'operations.mjs'), fakeManagedOperations(dataDir))
  if (isolated) {
    await symlink(
      operationsDir,
      join(dirname(isolated.packageDir), 'dsh-plugin-manager'),
      directoryLinkType
    )
  }
  await seedPluginArtifacts(dataDir)
  const artifactFile = join(dataDir, 'plugin-artifact-fixture.json')
  const artifacts = JSON.parse(await readFile(artifactFile, 'utf8')) as {
    json: Record<string, unknown>
    bytes: Record<string, string>
  }
  for (const base of ['https://registry.npmjs.org', 'https://registry.npmmirror.com']) {
    const name = 'new-plugin'
    const version = LATEST_VERSION
    const tarball = `${base}/${name}/-/${name}-${version}.tgz`
    artifacts.json[`${base}/${name}/${version}`] = {
      name,
      version,
      engines: { dsh: '>=0.1.7-rc.2' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dist: { tarball, integrity: pluginArtifactIntegrity(name, version) }
    }
    artifacts.bytes[tarball] = pluginArtifactBytes(name, version).toString('base64')
  }
  await writeFile(artifactFile, JSON.stringify(artifacts))
  await writeFile(
    join(dataDir, 'plugin-release-notes.md'),
    '# Fixture release\n\nOffline E2E package information.\n',
    'utf8'
  )
}

export const FAKE_PLUGIN_MANIFEST = {
  name: 'demo-plugin',
  version: '1.0.0',
  description: '示例插件',
  author: 'demo-author',
  license: 'MIT',
  repository: { type: 'git', url: 'git+https://github.com/demo/demo-plugin.git' },
  dependencies: { 'left-pad': '^1.0.0' },
  peerDependencies: { '@deepseek-ai/dsh': '>=0.1.7-rc.2' },
  engines: { node: '>=20' },
  dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } }
}

/**
 * demo-plugin 的 1×1 WebP 图标（42 字节）。
 * 图标格式必须覆盖非 SVG：MIME 若按 SVG 写死，浏览器解码失败、naturalWidth 为 0。
 */
const FAKE_PLUGIN_ICON_WEBP = Buffer.from(
  'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
  'base64'
)

/** 读取假 dsh 的 add/remove 记录。文件不存在时视为空。 */
export async function readMutations(mutationLog: string): Promise<FakeMutation[]> {
  try {
    const text = await readFile(mutationLog, 'utf8')
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as FakeMutation)
  } catch {
    return []
  }
}

/** 与渲染层 fmtLogTime 同口径（本地时区，YYYY-MM-DD HH:mm:ss）。 */
export function fmtLogTime(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/**
 * 重建数据目录并播种假 dsh 与假包清单。
 *
 * 同时设置 `DSH_E2E_PLUGIN_ADD_LOG`：假 bin.js 由应用进程 spawn，继承启动环境，
 * 因此必须在 `launchPluginApp` 之前写进 `process.env`。
 */
export async function seedPluginFixture(dataDir: string): Promise<PluginFixture> {
  const target = resolve(dataDir)
  if (
    dirname(target) !== resolve(process.cwd(), 'hub-data') ||
    !target.split(sep).at(-1)?.startsWith('e2e-')
  )
    throw new Error('Refuse cleanup outside isolated E2E data root')
  await rm(dataDir, { recursive: true, force: true })
  const runtimeDir = join(dataDir, 'runtimes', `dsh-${VERSION}`)
  const runtime = await seedIsolatedRuntimeFixture(runtimeDir, VERSION, fakeBin(dataDir))
  const entryDir = runtime.entryDir
  await seedManagedPluginFixture(dataDir, entryDir, {
    packageDir: runtime.packageDir,
    storeDir: runtime.storeDir
  })

  const pluginDir = join(dataDir, 'fake-plugin')
  await mkdir(join(pluginDir, 'assets'), { recursive: true })
  await writeFile(
    join(pluginDir, 'package.json'),
    JSON.stringify({ ...FAKE_PLUGIN_MANIFEST, icon: './assets/icon.webp' }),
    'utf8'
  )
  await writeFile(join(pluginDir, 'assets', 'icon.webp'), FAKE_PLUGIN_ICON_WEBP)
  // 第二个插件的假包清单：与 demo-plugin 同构，仅名称/作者不同（配合 DSH_E2E_PLUGIN_SECOND）。
  const otherManifest = { ...FAKE_PLUGIN_MANIFEST, name: 'other-plugin', author: 'other-author' }
  const otherDir = join(dataDir, 'fake-plugin-2')
  await mkdir(otherDir, { recursive: true })
  await writeFile(join(otherDir, 'package.json'), JSON.stringify(otherManifest), 'utf8')
  // 本地安装插件的假包清单：版本由本地 package.json 决定（列表版本是 file: 安装说明）。
  const localManifest = {
    ...FAKE_PLUGIN_MANIFEST,
    name: 'local-plugin',
    version: LOCAL_PLUGIN_VERSION,
    // 包清单声明的仓库与本地工作树的 GitHub remote 不同：详情应优先展示工作树 remote。
    repository: { type: 'git', url: 'git+https://github.com/demo/local-plugin-manifest.git' }
  }
  const localDir = join(dataDir, 'fake-plugin-local')
  await mkdir(join(localDir, '.git'), { recursive: true })
  await writeFile(join(localDir, 'package.json'), JSON.stringify(localManifest), 'utf8')
  await writeFile(
    join(localDir, '.git', 'config'),
    '[remote "origin"]\n\turl = git@github.com:demo/local-plugin-git.git\n',
    'utf8'
  )

  const mutationLog = join(dataDir, 'plugin-mutations.jsonl')
  process.env.DSH_E2E_PLUGIN_ADD_LOG = mutationLog
  return { dataDir, mutationLog, entryDir }
}

/**
 * 启动应用并等到渲染层加载完成；插件用例的每次（重）启动都走这里。
 *
 * 首个实例创建前注册表是空的，主区渲染 `view-empty`（`App.tsx` 的 `instances.length === 0`
 * 分支），此后才是 `view-home`；重启时若恢复了上次的详情页则是 `view-detail`。三者任一出现
 * 都说明 `loaded` 已置位、IPC 可用。
 */
export async function launchPluginApp(
  dataDir: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    args: buildLaunchArgs(),
    env: e2eEnv(dataDir, {
      ...securityReportEnv(dataDir, {
        fingerprint: pluginArtifactIntegrity('demo-plugin', LATEST_VERSION)
      }),
      DSH_HUB_E2E_PLUGIN_ARTIFACTS: '1',
      DSH_HUB_E2E_RELEASE_NOTES: join(dataDir, 'plugin-release-notes.md'),
      ...extraEnv
    })
  })
  const win = await app.firstWindow()
  await expect(
    win
      .getByTestId('view-home')
      .or(win.getByTestId('view-empty'))
      .or(win.getByTestId('view-detail'))
      .first()
  ).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  return { app, win }
}

/**
 * 播种一个固定 `VERSION` 的本机实例，并写好 profile 的加载清单：
 * 清单决定「启用/禁用」，假官方 operations 仅更新此隔离 profile 的依赖与包清单。
 */
export async function seedInstance(win: Page, dataDir: string): Promise<string> {
  const created = await win.evaluate(
    async (version) =>
      window.dshHub.instances.create({
        transport: 'local',
        name: '插件测试实例',
        authMode: 'none',
        dshVersion: version
      }),
    VERSION
  )
  expect(created.ok).toBe(true)
  if (!created.ok) throw new Error('创建实例失败')

  const profileDir = join(dataDir, 'homes', created.value.id, 'profiles', 'web')
  await mkdir(profileDir, { recursive: true })
  await writeFile(
    join(profileDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dsh-profile-web',
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-plugin', 'other-plugin'] } },
        dependencies: { 'demo-plugin': '1.0.0', 'other-plugin': '1.0.0' }
      },
      undefined,
      2
    )}\n`,
    'utf8'
  )
  for (const [name, source] of [
    ['demo-plugin', 'fake-plugin'],
    ['other-plugin', 'fake-plugin-2']
  ]) {
    const targetDir = join(profileDir, 'node_modules', name!)
    await mkdir(targetDir, { recursive: true })
    await writeFile(
      join(targetDir, 'package.json'),
      await readFile(join(dataDir, source!, 'package.json'), 'utf8')
    )
    if (name === 'demo-plugin') {
      await mkdir(join(targetDir, 'assets'), { recursive: true })
      await writeFile(join(targetDir, 'assets', 'icon.webp'), FAKE_PLUGIN_ICON_WEBP)
    }
  }
  await seedNativePnpmProfileFixture(dataDir, profileDir)
  await win.reload()
  await expect(win.getByTestId('view-home')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  return created.value.id
}

/**
 * 等待加载与刷新恢复后打开测试实例详情；已经位于详情时不再导航。
 * 打开入口只取自总览，避免匹配详情页的返回总览按钮。
 */
export async function openDetail(win: Page): Promise<void> {
  const home = win.getByTestId('view-home')
  const detail = win.getByTestId('view-detail')
  await expect(home.or(detail).first()).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  if (!(await detail.isVisible())) {
    await home.locator('button[data-testid^="detail-"]').first().click()
  }
  await expect(detail).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await expect(win.getByTestId('plugins-card')).toBeVisible({ timeout: E2E_TIMEOUT.operation })
}

/** 展开插件详情（已展开时不再点，避免收起）。 */
export async function expandDetail(win: Page): Promise<void> {
  const detail = win.getByTestId('plugin-detail-demo-plugin')
  if (!(await detail.isVisible())) await win.getByTestId('plugin-expand-demo-plugin').click()
  await expect(detail).toBeVisible()
}

/** 版本目录选择与精确版本确认是两个步骤，点击列表操作不直接授权升级。 */
export async function openUpgradeConfirmation(
  win: Page,
  name = 'demo-plugin',
  version = LATEST_VERSION
): Promise<void> {
  await win.getByTestId(`plugin-upgrade-${name}`).click()
  const versions = win.getByTestId('plugin-version-dialog')
  await expect(versions).toBeVisible({ timeout: E2E_TIMEOUT.operation })
  await versions.locator(`input[type="radio"][value="${version}"]`).check()
  await win.getByTestId('plugin-version-continue').click()
  await expect(win.getByTestId('upgrade-confirm-dialog')).toBeVisible({
    timeout: E2E_TIMEOUT.operation
  })
}
