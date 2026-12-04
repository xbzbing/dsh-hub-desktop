import { rm } from 'node:fs/promises'
import { afterEach, vi, type Mock } from 'vitest'
import type { PluginManagerOptions } from './plugin-manager'
import type { LocalInstance } from '@shared/contracts'
import type { CommandResult, CommandRunner } from './exec-file'
import type { PluginCheckState, PluginStateStore } from './plugin-state'
import type { ProfileBundleStore, ProfileBundles } from './profile-bundles'
import type { PluginManifest, ProfileListEntry } from './plugin-info'
import { splitNpmSpec, classifyPluginSpec } from './plugin-spec'
import { pluginRegistryUrl } from '@shared/settings'

/** 路径分隔符归一化，使断言在 win32（反斜杠）与 POSIX 上一致。 */
export const toPosix = (path: string): string => path.replace(/\\/g, '/')

/** 成功应答，stdout 缺省为空。 */
export function okResult(stdout = ''): CommandResult {
  return { code: 0, stdout, stderr: '' }
}

/** run 桩的一侧应答：stdout 字符串、完整 CommandResult，或按 args 决定的函数。 */
export type StubAnswer =
  string | CommandResult | ((args: string[]) => StubValue | Promise<StubValue>)

/** 应答函数可返回的两种形态：stdout 字符串或完整 CommandResult。 */
type StubValue = string | CommandResult

/** 精确版本查询和目录查询均返回独立、可核验的 registry 元数据。 */
export function fakeMetadata(args: string[]): string {
  const spec = args[args.indexOf('view') + 1]
  if (!spec) throw new Error('fixture view 缺少包 spec')
  const { name, requested } = splitNpmSpec(spec)
  const version = requested && /^\d+\.\d+\.\d+/.test(requested) ? requested : '1.2.0'
  return JSON.stringify({
    name,
    version,
    versions: ['1.1.0', '1.2.0', version],
    'dist-tags': { latest: version },
    engines: { node: '>=20' },
    peerDependencies: { '@deepseek-ai/dsh': '>=0.1.7-rc.2' },
    dsh: { bundle: { patch: 'cordis.patch.yml' }, client: true }
  })
}

export type StatefulRun = Mock<CommandRunner> & {
  readonly readManifest: (dir: string) => PluginManifest | null
}

/**
 * list 字符串作为初始依赖快照；函数应答保留原边界。成功 add/remove 同步依赖与 manifest，
 * store add 只准备缓存。undefined view 使用合法元数据，显式空字符串仍是错误应答。
 */
export function fakeRun(view?: StubAnswer, list: StubAnswer = LIST_JSON): StatefulRun {
  const answer = async (spec: StubAnswer, args: string[]): Promise<CommandResult> => {
    const value = typeof spec === 'function' ? await spec(args) : spec
    return typeof value === 'string' ? okResult(value) : value
  }
  let initial: ProfileListEntry[] | null = null
  try {
    if (typeof list === 'string') {
      const parsed: unknown = JSON.parse(list)
      if (Array.isArray(parsed)) initial = parsed as ProfileListEntry[]
    }
  } catch {
    /* 无效 list 保留原应答，供错误用例验证。 */
  }
  const dependencies = { ...initial?.[0]?.dependencies }
  const manifests = new Map<string, PluginManifest | null>()
  for (const [name, dep] of Object.entries(dependencies)) {
    const manifest = manifestFor(dep.path ?? name)
    manifests.set(name, manifest ? structuredClone(manifest) : null)
  }
  const run = vi.fn<CommandRunner>(async (_command, args) => {
    if (args.includes('list')) {
      return initial
        ? okResult(JSON.stringify([{ ...initial[0], dependencies }]))
        : answer(list, args)
    }
    if (args.includes('view')) return answer(view ?? fakeMetadata, args)
    const result = await answer(view === undefined ? '' : view, args)
    if (result.code !== 0 || args.includes('store')) return result
    if (args.includes('remove')) {
      const name = args[args.indexOf('remove') + 1]
      if (!name) throw new Error('fixture remove 缺少包名')
      delete dependencies[name]
      manifests.set(name, null)
    }
    if (args.includes('add')) {
      const spec = args[args.indexOf('add') + 1]
      if (!spec) throw new Error('fixture add 缺少包 spec')
      const npm = classifyPluginSpec(spec) === 'npm'
      const { name, requested } = npm
        ? splitNpmSpec(spec)
        : { name: 'source-plugin', requested: null }
      const version = requested ?? '1.2.0'
      const source = args[args.indexOf('--registry') + 1] ?? pluginRegistryUrl('npmmirror')
      dependencies[name] = {
        from: npm ? name : spec,
        version,
        ...(npm
          ? { resolved: `${source}/${name}/-/${name.split('/').at(-1)}-${version}.tgz` }
          : {}),
        path: `/node_modules/${name}`
      }
      manifests.set(name, {
        ...(manifestFor(name) ?? JSON.parse(fakeMetadata(['view', `${name}@${version}`]))),
        name,
        version
      })
    }
    return result
  })
  return Object.defineProperty(run, 'readManifest', {
    get:
      () =>
      (dir: string): PluginManifest | null => {
        const path = toPosix(dir)
        const name = path.includes('/node_modules/') ? path.split('/node_modules/').at(-1)! : path
        return manifests.has(name) ? manifests.get(name)! : initial ? null : manifestFor(dir)
      }
  }) as StatefulRun
}

export const now = new Date().toISOString()

export function localInstance(overrides: Partial<LocalInstance> = {}): LocalInstance {
  return {
    id: 'inst-1',
    name: 'local',
    transport: 'local',
    authMode: 'auto',
    notes: null,
    createdAt: now,
    updatedAt: now,
    dshVersion: '0.1.7-rc.2',
    port: 3080,
    profile: null,
    launcher: null,
    useDefaultSpace: false,
    runCommand: null,
    autoStart: false,
    ...overrides
  } as LocalInstance
}

/** 假安装器：只需给出一个已装 entry 供 resolveDshEntry 命中。 */
export function fakeInstaller(): PluginManagerOptions['installer'] {
  return {
    listInstalled: async () => [
      {
        version: '0.1.7-rc.2',
        dir: '/runtimes/dsh-0.1.7-rc.2',
        entry: '/runtimes/dsh-0.1.7-rc.2/bin.js',
        installedAt: now
      }
    ],
    listAvailableVersions: async () => [],
    resolveDefaultVersion: async () => '0.1.7-rc.2',
    isInstalled: async () => true,
    install: async () => ({ version: '0.1.7-rc.2', dir: '', entry: '', installedAt: now }),
    ensureInstalled: async () => ({ version: '0.1.7-rc.2', dir: '', entry: '', installedAt: now }),
    resolveEntry: () => '/runtimes/dsh-0.1.7-rc.2/bin.js',
    hasIncompleteInstall: async () => false,
    resolveLatestVersion: async () => '0.1.7-rc.2',
    resolveGlobalPrefix: async () => null,
    installGlobal: async () => undefined,
    dispose: () => undefined
  }
}

/** 内存版 profile 清单：验证启用/禁用只改 bundles、保留 dependencies。 */
export function fakeBundles(initial: { bundles: string[]; dependencies: string[] }): {
  store: ProfileBundleStore
  calls: Array<{ name: string; enabled: boolean; insertAt?: number }>
  current: ProfileBundles
} {
  const state = { current: { ...initial } }
  const calls: Array<{ name: string; enabled: boolean; insertAt?: number }> = []
  const store: ProfileBundleStore = {
    read: async () => ({ ...state.current }),
    setEnabled: async (_dir, name, enabled, insertAt) => {
      calls.push({ name, enabled, ...(insertAt === undefined ? {} : { insertAt }) })
      const without = state.current.bundles.filter((item) => item !== name)
      if (!enabled) state.current.bundles = without
      else if (!state.current.bundles.includes(name)) {
        const at =
          insertAt !== undefined && insertAt >= 0 && insertAt <= without.length
            ? insertAt
            : without.length
        state.current.bundles = [...without.slice(0, at), name, ...without.slice(at)]
      }
      return state.current.bundles
    }
  }
  return { store, calls, current: state.current as ProfileBundles }
}

export const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** 完整的检查状态字面量（缺省为空状态），避免每处重复列全部字段。 */
export function stateWith(patch: Partial<PluginCheckState> = {}): PluginCheckState {
  return {
    lastCheckedAt: null,
    updates: {},
    published: {},
    bundleIndex: {},
    runtimeVersion: null,
    autoDisabled: [],
    versionLocks: {},
    ...patch
  }
}

/** 内存版状态存储：验证检查结果落盘与读回。 */
export function memoryStore(): PluginStateStore {
  const files = new Map<string, PluginCheckState>()
  return {
    read: async (instanceId) => files.get(instanceId) ?? stateWith(),
    write: async (instanceId, state) => {
      files.set(instanceId, state)
    }
  }
}

export const LIST_JSON = JSON.stringify([
  {
    name: 'dsh-profile-web',
    dependencies: {
      '@xbzbing/dsh-git-panel': {
        from: '@xbzbing/dsh-git-panel',
        version: '1.1.0',
        resolved: 'https://registry.npmjs.org/@xbzbing/dsh-git-panel/-/dsh-git-panel-1.1.0.tgz',
        path: '/node_modules/@xbzbing/dsh-git-panel'
      },
      'dsh-free-search': {
        from: 'dsh-free-search',
        version: '0.4.39',
        resolved: 'https://registry.npmjs.org/dsh-free-search/-/dsh-free-search-0.4.39.tgz',
        path: '/node_modules/dsh-free-search'
      }
    }
  }
])

/** 本地 file: 安装的插件：列表里的 version 是安装说明，真实版本在本地 manifest。 */
export const LOCAL_LIST_JSON = JSON.stringify([
  {
    name: 'dsh-profile-web',
    dependencies: {
      'local-plugin': {
        from: 'local-plugin',
        version: 'file:../local-plugin',
        path: '/node_modules/local-plugin'
      }
    }
  }
])

export const GIT_PANEL_MANIFEST = {
  name: '@xbzbing/dsh-git-panel',
  version: '1.1.0',
  description: 'Git panel',
  license: 'MIT',
  author: 'xbzbing',
  repository: { type: 'git', url: 'git+https://github.com/xbzbing/dsh-git-panel.git' },
  icon: './icon.svg',
  dependencies: {},
  peerDependencies: { '@deepseek-ai/dsh': '>=0.1.7-rc.2' },
  engines: { node: '^22.19.0 || >=24.0.0' },
  dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } }
}

export const FREE_SEARCH_MANIFEST = {
  name: 'dsh-free-search',
  version: '0.4.39',
  description: 'Search',
  license: 'MIT',
  dependencies: { 'some-dep': '^1.0.0' },
  peerDependencies: { '@deepseek-ai/dsh-tools': '^0.1.7-rc.1' },
  engines: { node: '>=20' },
  dsh: { bundle: { patch: 'cordis.patch.yml' }, client: true }
}

export function manifestFor(dir: string): Record<string, unknown> | null {
  if (dir.includes('git-panel')) return GIT_PANEL_MANIFEST
  if (dir.includes('free-search')) return FREE_SEARCH_MANIFEST
  return null
}

export function baseOptions(run: PluginManagerOptions['run']): PluginManagerOptions {
  const dynamic = run && 'readManifest' in run ? (run as StatefulRun) : null
  return {
    installer: fakeInstaller(),
    dataRoot: '/data',
    operationDataRoot: null,
    run,
    readManifest: dynamic?.readManifest ?? manifestFor,
    bundleStore: fakeBundles({
      bundles: ['@xbzbing/dsh-git-panel', 'dsh-free-search'],
      dependencies: ['@xbzbing/dsh-git-panel', 'dsh-free-search']
    }).store,
    supportsManagedProbe: async () => true,
    runManagedPlugin: vi.fn(async (instance, args, entry, registry, options) => {
      const result = await run!(
        '/runtimes/dsh-0.1.7-rc.2/node',
        [
          entry.entry,
          'plugin',
          '--profile',
          instance.profile ?? 'web',
          ...args,
          ...(registry ? ['--registry', pluginRegistryUrl(registry)] : [])
        ],
        { signal: options?.signal }
      )
      if (result.code !== 0) throw new Error(result.stderr || `exit ${result.code}`)
      return result
    }),
    artifactPreparer: {
      prepare: async ({ name, version }) => ({
        path: `/test-artifacts/${encodeURIComponent(name)}-${version}.tgz`,
        integrity: 'sha512-test-artifact',
        dispose: async () => undefined
      })
    },
    prepareRuntime: async () => () => undefined,
    readIcon: () => 'PHN2Zz48L3N2Zz4=',
    resolveNode: () => '/runtimes/dsh-0.1.7-rc.2/node',
    // 注入桩避免真实起登录 shell（默认 resolveShellEnvOnce 会 spawn shell，拖慢并引入环境依赖）。
    inheritShellEnv: () => false,
    shellEnv: async () => null,
    loginPath: async () => null,
    // 默认内存状态存储：避免测试写真实磁盘（dataRoot 是虚构路径）。
    stateStore: memoryStore()
  }
}
