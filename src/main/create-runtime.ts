import { app, BrowserWindow } from 'electron'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { DSH_VERSION_PROGRESS_EVENT, INSTANCE_STATUS_EVENT } from '@shared/contracts'
import type {
  InstanceRuntimeStatus,
  InstanceStatusEvent,
  RuntimeConfirmRequest
} from '@shared/contracts'
import {
  pluginRegistryFromUrl,
  resolveLanguage,
  sanitizeEnvRegistry,
  type Settings
} from '@shared/settings'
import { mapRuntimeTransition } from './audit/audit-mapping'
import type { AuditEntry } from './audit/audit-log'
import { startAutoStartInstances } from './local-runtime/auto-start'
import { createLocalRuntime } from './local-runtime/local-runtime'
import { createExternalDshScanner } from './local-runtime/external-dsh'
import type { LocalRuntimeManager } from './local-runtime/local-runtime'
import { createRuntimeInstaller } from './local-runtime/runtime-installer'
import { createSystemDshInstaller } from './local-runtime/system-dsh-install'
import type {
  BundledPnpm,
  RuntimeInstaller,
  RuntimeInstallerOptions
} from './local-runtime/runtime-installer'
import { isNativePnpmExecutable, runCommand, spawnPnpm } from './local-runtime/pnpm-invocation'
import { resolveE2ERuntimeRegistry } from './local-runtime/runtime-e2e-registry'
import { assertNativePnpmProfile } from './local-runtime/pnpm-profile-compatibility'
import { createPluginManager } from './local-runtime/plugin-manager'
import { resolveLoginPathOnce } from './local-runtime/login-path'
import { resolveBaseEnv, resolveShellEnvOnce } from './local-runtime/shell-env'
import { configurePluginMessages, pluginMessage } from './local-runtime/plugin-messages'
import { acquirePluginMutationProfile } from './local-runtime/plugin-profile-admission'
import { createPluginSecurityChecker } from './local-runtime/plugin-security'
import { createPluginArtifactPreparer } from './local-runtime/plugin-artifacts'
import { createE2EPluginArtifactFetcher } from './local-runtime/plugin-e2e-artifacts'
import type { PluginManager } from './local-runtime/plugin-manager'
import type { PackageInfoFetchers, ReleaseNotesInput } from './local-runtime/plugin-package-info'
import type { PluginDownloads, PluginReleaseNotes, PluginSecurityReport } from '@shared/contracts'
import { createPathProbe } from './local-runtime/runtime-source'
import type { PathProbe } from './local-runtime/runtime-source'
import { materializeNodeCarrier } from './shell/node-carrier'
import { nodeModeExecutable } from './node-mode'
import type { InstanceStore } from './registry/instance-store'
import { isEmptyPatch, runtimeWritebackPatch } from './registry/runtime-writeback'
import { createPromptBroker } from './ssh/prompt-broker'
import type { PromptBroker } from './ssh/prompt-broker'
import { createHttpEndpoints } from './transport/http-endpoint'
import type { HttpEndpointManager } from './transport/http-endpoint'
import { killProcessTreeAndWait } from './transport/spawn'
import type { InstanceProxy } from './proxy/instance-proxy'
import { createSshTunnels } from './transport/ssh-tunnel'
import type { SshTunnelManager } from './transport/ssh-tunnel'
import { systemLocale } from './system-locale'

export interface RuntimeControllerDeps {
  /** 数据根目录（运行时与 npm 缓存目录） */
  dataRoot: string
  /** 实例注册表（端口/版本回写、自动启动清单） */
  store: InstanceStore
  /** 当前偏好（npm registry 取值） */
  readSettings: () => Settings
  /** 主进程维护的运行时状态表（状态推进的上次值） */
  runtimeStates: Map<string, InstanceRuntimeStatus>
  auditWrite: (entry: AuditEntry) => void
  /** 系统通知（按偏好决定发不发） */
  notify: (event: InstanceStatusEvent, previous: InstanceRuntimeStatus | null) => void
  /** 实例状态变化后刷新托盘状态行 */
  refreshTrayStatus: () => void
  /** 实例停止后回收其工作区视图 */
  closeWorkspace: (instanceId: string) => void
  /** 本机实例状态推进（仅 local）；供休眠阻止按运行中的本机实例决定是否持有电源断言 */
  onLocalStatus?: (event: InstanceStatusEvent) => void
  /** 远程 HTTP 实例的代理；未装配时直连。 */
  proxy?: InstanceProxy
}

export interface RuntimeController {
  runtime: LocalRuntimeManager
  promptBroker: PromptBroker
  tunnels: SshTunnelManager
  httpEndpoints: HttpEndpointManager
  installer: RuntimeInstaller
  pathProbe: PathProbe
  /** 系统 dsh 的安装方式探测与原位 npm 升级。 */
  systemDsh: ReturnType<typeof createSystemDshInstaller>
  /** dsh 插件管理器（仅本机实例）。 */
  pluginManager: PluginManager
  /** 在状态订阅与窗口就位后拉起勾选了自动启动的本机实例 */
  startAutoStart: () => void
}

/** 打包版必须具备完整安装器；开发环境缺少暂存包时才允许探测系统 pnpm。 */
function resolveBundledPnpm(): BundledPnpm | undefined {
  const executable = process.platform === 'win32' ? 'pnpm.exe' : 'pnpm'
  const pnpmExecutable = app.isPackaged
    ? join(process.resourcesPath, 'pnpm-runtime', 'pnpm', executable)
    : join(app.getAppPath(), 'build', 'pnpm-runtime', 'pnpm', executable)
  if (isNativePnpmExecutable(pnpmExecutable)) return { pnpmExecutable }
  if (app.isPackaged) throw new Error(pluginMessage('main.runtime.pnpmMissing'))
  return undefined
}

/**
 * 本地运行时、SSH 隧道、HTTP 端点与提示代理的初始化，以及状态事件接线。
 */
export function createRuntimeController(deps: RuntimeControllerDeps): RuntimeController {
  configurePluginMessages(() => resolveLanguage(deps.readSettings().language, systemLocale()))
  /** 运行时确认的应答代理；装配完成前收到确认一律按「取消」处理 */
  let promptBroker: PromptBroker | null = null
  const bundledPnpm = resolveBundledPnpm()
  mkdirSync(deps.dataRoot, { recursive: true })
  const canonicalDataRoot = realpathSync(deps.dataRoot)
  const nodeFallbackBinDir = dirname(
    materializeNodeCarrier({
      binDir: join(canonicalDataRoot, 'node-bin'),
      nodeCommand: nodeModeExecutable()
    })
  )
  if (bundledPnpm !== undefined) {
    bundledPnpm.env = {
      PATH: [process.env.PATH ?? '', dirname(nodeModeExecutable()), nodeFallbackBinDir]
        .filter(Boolean)
        .join(delimiter)
    }
  }
  const pnpmBinDir = bundledPnpm === undefined ? undefined : dirname(bundledPnpm.pnpmExecutable)
  const e2eRuntimeRegistry = resolveE2ERuntimeRegistry({
    dataRoot: canonicalDataRoot,
    dataDir: process.env.DSH_HUB_DATA_DIR,
    projectRoot: app.getAppPath(),
    packaged: app.isPackaged,
    enabled: process.env.DSH_HUB_E2E_RUNTIME_REGISTRY === '1'
  })
  // 仅已校验的隔离 E2E 执行环境屏蔽系统 Node 候选；安装器与脚本执行仍是真实进程。
  const e2eExecutionPath = [
    pnpmBinDir,
    dirname(nodeModeExecutable()),
    nodeFallbackBinDir,
    process.env.PATH
  ]
    .filter(Boolean)
    .join(delimiter)
  const runtimeCommands: Pick<RuntimeInstallerOptions, 'run' | 'runPnpm'> =
    e2eRuntimeRegistry === undefined
      ? {}
      : {
          run: (command, args, options) =>
            runCommand(command, args, {
              ...options,
              env: { ...options?.env, PATH: e2eExecutionPath }
            }),
          runPnpm: (invocation, args, options) =>
            spawnPnpm(invocation, args, {
              ...options,
              env: { ...options.env, PATH: e2eExecutionPath }
            })
        }

  // npm registry 可经环境变量覆盖：默认跟随系统 npm 配置；
  // 内网/海外网络慢时可指到镜像，如 DSH_HUB_NPM_REGISTRY=https://registry.npmmirror.com。
  // registry 是整条下载链的信任根（自证完整性且执行生命周期脚本），环境变量与设置项走
  // 同一 https-only 校验：非法值丢弃并告警，绝不让明文 http 镜像重开 MITM → 任意代码路径。
  const rawEnvNpmRegistry = process.env['DSH_HUB_NPM_REGISTRY']
  const envNpmRegistry = sanitizeEnvRegistry(rawEnvNpmRegistry)
  if (rawEnvNpmRegistry?.trim() && envNpmRegistry === undefined) {
    console.warn('[main] DSH_HUB_NPM_REGISTRY 不是合法的 https 镜像地址，已忽略')
  }
  /** 生效镜像地址：设置优先，其次环境变量；空串 = 跟随系统 npm 配置。 */
  const effectiveRegistry = (): string => deps.readSettings().npmRegistry || envNpmRegistry || ''
  const runtimeRegistry = (): string => e2eRuntimeRegistry ?? effectiveRegistry()
  const installer = createRuntimeInstaller({
    runtimesDir: join(canonicalDataRoot, 'runtimes'),
    cacheDir: join(canonicalDataRoot, 'pnpm-cache'),
    getRegistry: () => runtimeRegistry() || undefined,
    ...runtimeCommands,
    bundledPnpm,
    confirmBuildScripts: (version, packages) =>
      confirmViaRenderer({ kind: 'dsh-dependency-builds', version, packages: [...packages] })
  })
  // 运行时确认走 hub 风格的渲染层对话框（prompt broker 推送 + 渲染层挂载时快照补拉）。
  // 无窗口可应答、broker 未装配或用户拒绝/超时，一律按「取消」处理——绝不静默下载、
  // 也不静默改写全局安装；无头 E2E 设 DSH_HUB_E2E_DECLINE_DOWNLOAD=1 同样直接取消，
  // 让本地实例启动快速到达确定的 stopped 终态。
  const confirmViaRenderer = (payload: RuntimeConfirmRequest): Promise<boolean> => {
    if (process.env['DSH_HUB_E2E_DECLINE_DOWNLOAD'] === '1') return Promise.resolve(false)
    if (promptBroker === null || BrowserWindow.getAllWindows().length === 0)
      return Promise.resolve(false)
    return promptBroker.requestConfirm(payload)
  }
  const pathProbe = createPathProbe()
  /**
   * 系统 dsh 的 npm 全局原位升级：npm 的查找范围与实例启动同源——先看完整登录 shell
   * 环境（nvm/asdf 等只在 .zshrc/.bashrc 里装配的目录），再退回登录 PATH；找不到就不开放代管。
   * 安装只写探测到的 npm 全局 prefix，不动 Hub 自有运行时。
   */
  const systemDsh = createSystemDshInstaller({
    path: async () => {
      const env = await resolveBaseEnv({
        base: process.env,
        inherit: deps.readSettings().inheritShellEnv,
        shellEnv: resolveShellEnvOnce,
        loginPath: resolveLoginPathOnce,
        platform: process.platform
      })
      return env.PATH ?? ''
    },
    registry: () => runtimeRegistry() || undefined
  })
  // E2E 注入点：更新内容取数默认真连 GitHub，无头测试不该依赖外网。
  // `DSH_HUB_E2E_RELEASE_NOTES` 指向一个文件，路径读入的 Markdown 作为固定正文。
  const e2eReleaseNotesPath = process.env['DSH_HUB_E2E_RELEASE_NOTES']
  const e2eReleaseNotes = e2eReleaseNotesPath
    ? readFileSync(e2eReleaseNotesPath, 'utf8')
    : undefined
  const packageInfoFetchers: PackageInfoFetchers | undefined =
    e2eReleaseNotes === undefined
      ? undefined
      : {
          fetchDownloads: async (): Promise<PluginDownloads | null> => null,
          fetchReleaseNotes: async (input: ReleaseNotesInput): Promise<PluginReleaseNotes> => ({
            text: e2eReleaseNotes,
            source: 'github-release' as const,
            pageUrl: input.fallbackPageUrl,
            truncated: false
          })
        }
  // E2E 注入点：安全检查默认真连 registry 并下载 tarball，无头测试不该依赖外网。
  // `DSH_HUB_E2E_SECURITY_REPORT` 指向一份固定的检查报告，命中时所有检查都返回它；
  // 设置关闭仍由 pluginManager 先短路为 disabled，不会走到这里。
  const e2eSecurityReportPath = process.env['DSH_HUB_E2E_SECURITY_REPORT']
  let e2eSecurityReport: PluginSecurityReport | null = null
  if (e2eSecurityReportPath !== undefined) {
    try {
      e2eSecurityReport = JSON.parse(
        readFileSync(e2eSecurityReportPath, 'utf8')
      ) as PluginSecurityReport
    } catch (error) {
      console.error('[main] 无法读取 DSH_HUB_E2E_SECURITY_REPORT，安全检查改用真实取数', error)
    }
  }
  const securityChecker =
    e2eSecurityReport === null
      ? createPluginSecurityChecker()
      : { check: async (): Promise<PluginSecurityReport> => e2eSecurityReport }
  const artifactFetcher = createE2EPluginArtifactFetcher({
    dataRoot: deps.dataRoot,
    enabled: process.env.DSH_HUB_E2E_PLUGIN_ARTIFACTS === '1',
    packaged: app.isPackaged,
    dataDir: process.env.DSH_HUB_DATA_DIR
  })
  const sharedProfileScanner = createExternalDshScanner({ hubPid: process.pid })
  const pluginManager = createPluginManager({
    installer,
    dataRoot: deps.dataRoot,
    pathProbe,
    pnpmBinDir,
    ...(bundledPnpm === undefined || artifactFetcher !== undefined
      ? {}
      : {
          pnpmPreflight: {
            command: bundledPnpm.pnpmExecutable,
            prefixArgs: [],
            env: bundledPnpm.env
          }
        }),
    nodeFallbackBinDir,
    assertPnpmProfile: async (profileDir, entry) => {
      let hostModulesDir: string | undefined
      try {
        const packageDir = dirname(dirname(realpathSync(entry)))
        const manifestPath = join(packageDir, 'package.json')
        const info = lstatSync(manifestPath)
        if (info.isFile() && !info.isSymbolicLink() && info.size <= 1024 * 1024) {
          const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
          if (
            manifest !== null &&
            typeof manifest === 'object' &&
            !Array.isArray(manifest) &&
            (manifest as Record<string, unknown>).name === '@deepseek-ai/dsh'
          ) {
            const modules = join(packageDir, 'node_modules')
            if (lstatSync(modules).isDirectory()) hostModulesDir = realpathSync(modules)
          }
        }
      } catch {
        // 没有可验证的 Host 提供目录时，既有链接按未知布局拒绝，空目录仍可首装。
      }
      await assertNativePnpmProfile(profileDir, { hostModulesDir })
    },
    securityChecker,
    ...(artifactFetcher ? { registryMetadataFetcher: artifactFetcher } : {}),
    ...(artifactFetcher
      ? {
          artifactPreparer: createPluginArtifactPreparer({
            dataRoot: deps.dataRoot,
            checker: securityChecker,
            fetcher: artifactFetcher
          })
        }
      : {}),
    securityEnabled: () => deps.readSettings().pluginSecurityCheck,
    // 与本机实例启动同源的环境继承：打包后 GUI 从 Finder/Dock 启动只继承 launchd 最小 PATH，
    // 缺 pnpm/node 目录会让 dsh plugin 转发 pnpm 失败；运行中改设置即时生效。
    inheritShellEnv: () => deps.readSettings().inheritShellEnv,
    // 插件命令的默认安装源跟随生效镜像（设置优先、环境变量次之）；运行中改设置即时生效。
    defaultRegistry: () => pluginRegistryFromUrl(effectiveRegistry()),
    packageInfoFetchers,
    getCurrentInstance: async (id) => {
      const record = await deps.store.get(id)
      return record?.transport === 'local' ? record : null
    },
    acquireProfile: (instance) =>
      acquirePluginMutationProfile(instance, {
        acquire: (target) => runtime.acquirePluginProfile(target),
        sharedProfilesDir: join(homedir(), '.dsh', 'profiles'),
        hasUnmanagedProfile: (profile) => sharedProfileScanner.hasUnmanagedProfile(profile)
      })
  })
  const runtime = createLocalRuntime({
    installer,
    dataRoot: deps.dataRoot,
    store: deps.store,
    pathProbe,
    systemDsh,
    killTreeAndWait: killProcessTreeAndWait,
    pnpmBinDir,
    nodeFallbackBinDir,
    // 登录 shell 完整环境继承开关：运行中改设置即时生效（下次启动实例时读取）。
    inheritShellEnv: () => deps.readSettings().inheritShellEnv,
    confirmDownload: (version) =>
      confirmViaRenderer({ kind: 'dsh-download', version, registry: runtimeRegistry() }),
    // 系统 dsh 原位升级会改写全局 npm 目录，所有使用该 dsh 的终端与实例都会跟随，必须二次确认。
    confirmSystemUpgrade: ({ latest, current, prefix }) =>
      confirmViaRenderer({ kind: 'system-dsh-upgrade', latest, current, prefix }),
    // dsh 运行时版本变更后的首次启动：核对已启用插件的 peer，自动禁用与新版不兼容的插件。
    beforeSpawn: async (instance, version) => {
      const result = await pluginManager.reconcileRuntime(instance, version)
      if (result.disabled.length > 0) {
        console.warn(
          '[main] 已自动禁用与 dsh %s 不兼容的插件：%s',
          version,
          result.disabled.map((item) => `${item.name}@${item.version}`).join('、')
        )
      }
    }
  })

  promptBroker = createPromptBroker({
    send: (channel, payload) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload)
      }
    }
  })
  const tunnels = createSshTunnels({
    dataRoot: deps.dataRoot,
    confirmHostKey: (request) => promptBroker?.requestHostKey(request) ?? Promise.resolve('reject'),
    askpass: (request) => promptBroker?.requestAskpass(request) ?? Promise.resolve(null)
  })
  const proxy = deps.proxy
  const httpEndpoints = createHttpEndpoints({
    ...(proxy === undefined
      ? {}
      : {
          prepare: (instance) => proxy.apply(instance),
          fetchFor: (instance) => proxy.fetchFor(instance)
        })
  })

  // 状态推进（local + ssh 共用同一通道）→ 广播到所有窗口；把实际端口/版本回写注册表
  // （transport 感知：ssh 的「端口」是隧道本地口 localPort，local 的才是监听 port）；
  // 回收已停止实例的窗口
  const handleStatusEvent = (event: InstanceStatusEvent): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(INSTANCE_STATUS_EVENT, event)
    }
    const previousStatus = deps.runtimeStates.get(event.id) ?? null
    for (const entry of mapRuntimeTransition(
      event.id,
      previousStatus === null ? null : { status: previousStatus },
      { status: event.status }
    )) {
      deps.auditWrite(entry)
    }
    // 写在不可测的闭包里,删掉后三关全绿);失败已在内部收敛为日志,绝不打断状态流。
    deps.notify(event, previousStatus)
    deps.runtimeStates.set(event.id, event.status)
    deps.refreshTrayStatus()
    if (event.status === 'running' && (event.port !== undefined || event.version !== undefined)) {
      void deps.store
        .get(event.id)
        .then((record) => {
          // 回写策略集中在纯函数里(可穷举测试):只有 hub 来源回写版本;
          // 而 store 拒绝空补丁(`补丁不能为空`)→ 必须在此跳过,否则每次接管都报错。
          const patch = runtimeWritebackPatch(event, record?.transport)
          if (isEmptyPatch(patch)) return null
          return deps.store.update(event.id, patch)
        })
        .catch((error: unknown) => console.error('[main] 回写实例运行信息失败：', error))
    }
    if (event.status === 'stopped') deps.closeWorkspace(event.id)
  }
  runtime.onStatus(handleStatusEvent)
  // 休眠阻止只认本机实例：local runtime 的事件仅覆盖 local 传输，ssh/http 不触发。
  if (deps.onLocalStatus) runtime.onStatus(deps.onLocalStatus)
  tunnels.onStatus(handleStatusEvent)
  httpEndpoints.onStatus(handleStatusEvent)
  // dsh 升级进度 → 广播到所有窗口（独立通道，不占用实例状态事件）。
  runtime.onUpgradeProgress((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(DSH_VERSION_PROGRESS_EVENT, event)
    }
  })

  const startAutoStart = (): void => {
    // 勾选「应用启动时自动拉起」的本机实例:在状态订阅与窗口就位后统一拉起。
    // 不 await:启动可能耗时数十秒(下载/安装运行时),失败经状态事件回推,不阻塞启动流程。
    const autoStartRuntime = runtime
    void startAutoStartInstances({
      list: () => deps.store.list(),
      start: (instance) => autoStartRuntime.start(instance),
      onError: (error) => console.error('[main] 启动时自动拉起实例失败：', error)
    })
  }

  return {
    runtime,
    promptBroker,
    tunnels,
    httpEndpoints,
    installer,
    pathProbe,
    systemDsh,
    pluginManager,
    startAutoStart
  }
}
