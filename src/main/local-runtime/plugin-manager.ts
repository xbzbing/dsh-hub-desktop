/**
 * 本机实例的 dsh 插件管理：列表、检查升级、安装（含安装前版本解析）、升级、卸载、包信息取数。
 *
 * 全部经 `dsh plugin --profile <p> <pnpm-args>` 转发（dsh 内部把 pnpm 参数原样透传，并自动
 * 维护 profile package.json 的 `dependencies` 与 `bundles` 数组）。DSH_HOME 与 profile 由
 * 主进程按实例推导，绝不采信渲染层路径；命令输出经 `redactLine` 脱敏。
 *
 * 安装源以枚举档位传入：URL 由主进程映射为 `--registry`，解析（view）与安装（add）必须同源，
 * 否则「看到的版本」与「装到的版本」可能来自不同 registry。
 *
 * 不 import Electron：dsh 可执行入口的解析复用安装器（隔离目录）与 PATH 探测，与启动同一判据。
 */
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import type {
  LocalInstance,
  PluginCheckSnapshot,
  PluginEnableResult,
  PluginProfileWindowState,
  PluginInfo,
  PluginInstallOptions,
  PluginInstallPlan,
  PluginMutationResult,
  PluginRemoveOptions,
  PluginPackageInfo,
  PluginRegistryOption,
  PluginSecurityOptions,
  PluginSecurityReport,
  PluginUpdateCheck,
  PluginUpgradeOptions,
  PluginQueuePreviewOptions,
  PluginEnqueueUpgradeInput,
  PluginUpgradeQueueApproval,
  PluginRegistryOptions,
  PluginVersionCatalog,
  PluginVersionLock,
  PluginOperationSnapshot
} from '@shared/contracts'
import { DEFAULT_PLUGIN_REGISTRY, pluginRegistryUrl } from '@shared/settings'
import { securityHardBlocked, securityNeedsAcknowledgement } from '@shared/plugin-security'
import { execFileResult } from './exec-file'
import type { CommandRunner } from './exec-file'
import { createPluginPreflight, PluginPreflightError } from './plugin-preflight'
import { preflightFailureMessage } from './plugin-preflight-message'
import type { PnpmInvocation } from './pnpm-invocation'
import type { RuntimeInstaller } from './runtime-installer'
import type { PathProbe } from './runtime-source'
import { InstanceStoreError } from '../registry/instance-store'
import { resolveLoginPathOnce } from './login-path'
import { resolveShellEnvOnce } from './shell-env'
import { evaluateDshPeers, npmUrlFrom } from './peer-compatibility'
import { createPluginStateStore, createPluginStateCoordinator } from './plugin-state'
import { createPluginUpdatePolicy } from './plugin-update-policy'
import {
  createProfileInventoryCache,
  type ProfileDependencyEntry,
  type ProfileInventory
} from './plugin-inventory-cache'
import { createPluginVersionCatalogReader } from './plugin-version-catalog'
import { createPluginOperations } from './plugin-operations'
import { createPluginUpgradeConfirmations } from './plugin-upgrade-confirmation'
import { pluginMessage } from './plugin-messages'
import { canonicalProfilePath } from './profile-path'
import { createPluginUpdateExecutor } from './plugin-update-executor'
import { createPluginArtifactPreparer } from './plugin-artifacts'
import {
  isManagedProfileQuarantined,
  assertPluginPnpmProfile,
  PnpmProfileAdmissionError,
  pluginCommandMutatesPackages,
  waitManagedProfileSettled,
  type PluginManagedCommandRunner
} from './plugin-managed-command'
import { comparePluginVersions, pluginSemver } from './plugin-version-compatibility'
import { rejectPluginLease } from './plugin-lease-guard'
import type { AutoDisabledPlugin, PluginPublishedSnapshot, PluginStateStore } from './plugin-state'
import { createRegistryMetadataReader } from './plugin-registry-meta'
import { createDshEntryResolver } from './plugin-dsh-entry'
import { createCheckStateWriter } from './plugin-check-state'
import { createPluginCommandRunner } from './plugin-command'
import { createProfileLockGuard } from './profile-lock'
import { profileWindowState } from './plugin-profile-window'
import { createInstallPlanResolver } from './plugin-install-plan'
import { createProfileBundleStore } from './profile-bundles'
import { userLayerDisablesHmr } from './profile-hmr'
import type { ProfileBundleStore } from './profile-bundles'
import { createPackageInfoFetchers } from './plugin-package-info'
import type { PackageInfoFetchers } from './plugin-package-info'
import { classifyPluginSpec, splitNpmSpec } from './plugin-spec'
import { isRegistryNotFound, publishedTimeMap } from './plugin-view-meta'
import { defaultApplication, profileHasHmr } from './plugin-hmr'
import type { PluginProfileLease } from './plugin-live-contracts'
import { createLivePluginAuxiliaryExecutor, createLivePluginExecutor } from './plugin-live-executor'
import {
  defaultReadIcon,
  defaultReadLocale,
  defaultReadManifest,
  infoFromPath as assembleInfo
} from './plugin-info'
import type { PluginLocale, PluginManifest, ProfileListEntry } from './plugin-info'
import { nodeModeExecutable } from '../node-mode'
import { disabledSecurityReport } from './plugin-security'
import { createRegistryArtifactFetcher } from './plugin-registry-fetcher'
import { fetchVersionManifest } from './plugin-security/registry'
import type { SecurityFetcher } from './plugin-security/net'
import type { PluginSecurityChecker } from './plugin-security'

/** HMR 判定与生效口径已抽出；此处再导出以保留既有导入路径。 */
export { profileHasHmr } from './plugin-hmr'
export type { PluginApplication } from './plugin-hmr'

/** 插件命令执行超时：pnpm 安装可能较慢，给足余量（与安装器同量级）。 */
const PLUGIN_COMMAND_TIMEOUT_MS = 10 * 60_000

/**
 * 列表命令单独的超时：它是纯本地读，正常在 1 秒内返回；只有被 profile 写锁挡住时才会拖到
 * dsh 自己的 120 秒上限。30 秒足够覆盖慢磁盘与大 profile，又不会让用户对着空列表等两分钟。
 */
const PLUGIN_LIST_TIMEOUT_MS = 30_000

/** 界面语言类型已随装配逻辑移到 plugin-info；此处再导出以保留既有导入路径。 */
export type { PluginLocale } from './plugin-info'

export interface PluginManagerOptions {
  installer: RuntimeInstaller
  /** 数据根目录：隔离空间实例的 DSH_HOME 落在 `<dataRoot>/homes/<id>`。 */
  dataRoot: string
  /** 操作回执的目录；null 用内存回执，适用于隔离的注入测试。 */
  operationDataRoot?: string | null
  runManagedPlugin?: PluginManagedCommandRunner['runManagedPlugin']
  /** Native pnpm 包变更前只读预检；失败不停止实例、不改写原有包布局。 */
  assertPnpmProfile?: (profileDir: string, entry: string) => Promise<void>
  supportsManagedProbe?: PluginManagedCommandRunner['supportsManagedProbe']
  artifactPreparer?: ReturnType<typeof createPluginArtifactPreparer>
  getCurrentInstance?: (instanceId: string) => Promise<LocalInstance | null>
  /** 获得安全更新租约；结束前阻止共享 profile 的实例启动。 */
  prepareRuntime?: (
    instance: LocalInstance,
    allowStop: boolean,
    onStopping: () => Promise<void>
  ) => Promise<() => void>
  acquireProfile?: (instance: LocalInstance) => Promise<PluginProfileLease>
  executeLive?: ReturnType<typeof createLivePluginExecutor>
  executeLiveAuxiliary?: ReturnType<typeof createLivePluginAuxiliaryExecutor>
  pathProbe?: PathProbe
  /** 随包分发 pnpm 启动器所在目录；提供时前置到插件命令 PATH，令 dsh 用自带 pnpm。 */
  pnpmBinDir?: string
  /** 升级前解析预检使用的 pnpm 入口；未提供时跳过预检（仅测试或缺少随包 pnpm 的开发态）。 */
  pnpmPreflight?: PnpmInvocation
  /** 预检命令执行器（注入便于测试）；缺省 execFileResult。 */
  preflightRun?: CommandRunner
  /** 单次预检超时；缺省 60 秒。 */
  preflightTimeoutMs?: number
  /** 应用 Node 的后置兜底目录，不替代真实 Node。 */
  nodeFallbackBinDir?: string
  /** 用户主目录来源；公共空间实例的 DSH_HOME 为 `<home>/.dsh`。缺省 os.homedir。 */
  homeDir?: () => string
  /** 默认 profile（实例未指定时）。缺省 'web'。 */
  profile?: string
  /** 命令执行器（注入便于测试）；缺省 execFileResult。 */
  run?: CommandRunner
  /** package.json 读取（注入便于测试）；缺省读磁盘。 */
  readManifest?: (dir: string) => PluginManifest | null
  /** icon 文件读取为 base64（注入便于测试）；缺省读磁盘。 */
  readIcon?: (path: string) => string | null
  /** locale JSON 读取（注入便于测试）；缺省读磁盘并解析。 */
  readLocale?: (path: string) => { meta?: { title?: string; description?: string } } | null
  /** 真实 node 解析（注入便于测试）；缺省按脚本同目录探测。 */
  resolveNode?: (scriptPath: string) => string | null
  /** Electron 自带 Node 兜底调用（缺省 execPath + ELECTRON_RUN_AS_NODE=1）。 */
  nodeInvocation?: { command: string; args: string[]; env: NodeJS.ProcessEnv }
  /**
   * 是否把登录 shell 完整环境合并进插件命令；false 时仅合并登录 PATH（回退）。
   * 缺省 true；由设置项 inheritShellEnv 决定，读取函数注入以便运行中改设置即时生效。
   * 与本机实例启动同源——打包后 GUI 从 Finder/Dock 启动只继承 launchd 最小 PATH，
   * pnpm/node 目录不在其中，`dsh plugin` 转发 pnpm 会「pnpm not found」而失败。
   */
  inheritShellEnv?: () => boolean
  /** 登录 shell 完整环境解析（含 .zshrc/.bashrc export）；null=不可用。缺省进程内缓存的真实解析。 */
  shellEnv?: () => Promise<Map<string, string> | null>
  /** 登录环境 PATH 解析（登录 shell / Windows 注册表）；null=不可用时回退继承 PATH。缺省进程内缓存的真实解析。 */
  loginPath?: () => Promise<string | null>
  /** 检查状态持久化（注入便于测试）；缺省写 `<dataRoot>/plugin-state/<id>.json`。 */
  stateStore?: PluginStateStore
  /** profile 加载清单读写（注入便于测试）；缺省直接读写 profile 的 package.json。 */
  bundleStore?: ProfileBundleStore
  /** 更新内容与下载量取数（注入便于测试）；缺省走 npm 下载量接口与 GitHub Release/CHANGELOG。 */
  packageInfoFetchers?: PackageInfoFetchers
  /** 安装/升级前的安全检查器；缺省不检查（单测）。 */
  securityChecker?: PluginSecurityChecker
  /** 安全检查开关；缺省 false（仅注入检查器的生产装配开启）。 */
  securityEnabled?: () => boolean
  /**
   * 插件命令（check/resolve/install/upgrade）未显式指定安装源时使用的默认档位；
   * 由设置项注入（读取函数，运行中改设置即时生效）。缺省 npmmirror。
   */
  defaultRegistry?: () => PluginRegistryOption
  /** 繁忙期间的纯 registry 增强信息读取，不通过 profile 命令。 */
  registryMetadataFetcher?: SecurityFetcher
}

/** 插件信息与检查结果的单一定义在 @shared/contracts；此处再导出以保留既有导入路径。 */
export type { PluginInfo, PluginUpdateCheck }

export interface PluginManager {
  list(instance: LocalInstance, locale?: PluginLocale): Promise<PluginInfo[]>
  check(instance: LocalInstance, name: string): Promise<PluginUpdateCheck>
  listVersions(
    instance: LocalInstance,
    name: string,
    options?: PluginRegistryOptions
  ): Promise<PluginVersionCatalog>
  setVersionLocked(
    instance: LocalInstance,
    name: string,
    locked: boolean
  ): Promise<PluginVersionLock | null>
  operations(instance: LocalInstance): Promise<PluginOperationSnapshot[]>
  cancelOperation(instance: LocalInstance, operationId: string): Promise<{ cancelled: boolean }>
  previewUpgradeQueueApproval(
    instance: LocalInstance,
    name: string,
    version: string,
    options?: PluginQueuePreviewOptions
  ): Promise<PluginUpgradeQueueApproval>
  enqueueUpgrade(
    instance: LocalInstance,
    input: PluginEnqueueUpgradeInput
  ): Promise<PluginOperationSnapshot>
  resumeUpgradeQueue(instance: LocalInstance): Promise<PluginOperationSnapshot[]>
  /** 同步停止新的 dispatch；未开始项随后落盘为 cancelled。 */
  stopUpgradeQueueAdmission(): Promise<void>
  drainUpgradeQueues(): Promise<void>
  /**
   * 安装前解析版本：npm 裸名/disc-tag 查 registry 选出版本（不再把 `latest` 直接交给安装），
   * github/file 原样返回（不联网、无法判定兼容性）。
   */
  resolveInstall(
    instance: LocalInstance,
    spec: string,
    options?: PluginInstallOptions
  ): Promise<PluginInstallPlan>
  /**
   * 安装插件；`enable === false` 时安装后把它移出加载清单（保留 dependency，落到「已禁用」），
   * 缺省按 dsh 的默认启用行为。
   */
  install(
    instance: LocalInstance,
    spec: string,
    options?: PluginInstallOptions
  ): Promise<PluginMutationResult>
  /** 安装/升级前的安全检查；设置关闭时返回 disabled 报告。 */
  securityCheck(
    instance: LocalInstance,
    spec: string,
    options?: PluginSecurityOptions
  ): Promise<PluginSecurityReport>
  /** 某版本的更新内容（GitHub Release → CHANGELOG → 无）与近 30 天下载量；取不到不是错误。 */
  packageInfo(instance: LocalInstance, name: string, version: string): Promise<PluginPackageInfo>
  /**
   * 升级到指定版本：默认与 check 同源（同一默认档位，随设置），`options.registry` 可在升级确认
   * 对话框改选安装源（选定后解析与安装同源）。
   *
   * 生效口径与 dsh 官方 `updateBundle`（Web 插件页的 Update）一致：有 HMR 时先停止并移除旧版本
   * 再安装新版本（新版本按全新装载热生效），目标版本装不上时把旧版本装回去；无 HMR 时新版本
   * 装在旧版本之上，报告需重启。升级不改变启用状态：升级前被禁用的插件装回后重新禁用。
   */
  upgrade(
    instance: LocalInstance,
    name: string,
    version: string,
    options?: PluginUpgradeOptions
  ): Promise<PluginMutationResult>
  remove(
    instance: LocalInstance,
    name: string,
    options?: PluginRemoveOptions
  ): Promise<PluginMutationResult>
  /** 读取该实例的持久化检查状态（含在飞检查），供渲染层挂载时恢复标记。 */
  checkState(instance: LocalInstance): Promise<PluginCheckSnapshot>
  /**
   * 该实例 profile 的窗口状态：当前是否被占用（操作窗口或只读窗口 / 预约），以及两类窗口各自的
   * 取得次数（见 PluginProfileWindowState）。渲染层的检查在发起前与返回后各读一次，
   * 据此决定不发起、整批收手或把这次失败记为跳过。
   */
  profileWindow(instance: LocalInstance): PluginProfileWindowState
  /** 启用/禁用插件（改 profile 的 bundles，保留 dependencies）；返回变更后的状态。 */
  setEnabled(instance: LocalInstance, name: string, enabled: boolean): Promise<PluginEnableResult>
  /**
   * dsh 运行时版本变更后的首次启动：核对已启用插件的 peer 是否兼容新版本，
   * 不兼容的自动禁用（移出 bundles）并返回明细。版本未变时为无操作。
   */
  reconcileRuntime(instance: LocalInstance, runtimeVersion: string): Promise<RuntimeReconcileResult>
}

/** 运行时变更后的核对结果。 */
export interface RuntimeReconcileResult {
  /** 本次是否真的做了核对（版本未变 / 无 profile 时为 false）。 */
  checked: boolean
  /** 因与新版 dsh 不兼容而被禁用的插件。 */
  disabled: AutoDisabledPlugin[]
}

export function createPluginManager(options: PluginManagerOptions): PluginManager {
  const run =
    options.run ??
    ((command, args, opts) =>
      execFileResult(command, args, {
        env: opts?.env,
        signal: opts?.signal,
        timeout: opts?.timeoutMs ?? PLUGIN_COMMAND_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024
      }))
  const readManifest = options.readManifest ?? defaultReadManifest
  const readIcon = options.readIcon ?? defaultReadIcon
  const readLocale = options.readLocale ?? defaultReadLocale
  const homeDir = options.homeDir ?? homedir
  const defaultProfile = options.profile ?? 'web'
  const resolveNode = options.resolveNode ?? defaultResolveNode
  /** PluginInfo 装配：读取器按注入项组装，装配逻辑在 plugin-info。 */
  const infoFromPath = assembleInfo.bind(null, { readManifest, readIcon, readLocale })
  const nodeInvocation = options.nodeInvocation ?? {
    command: nodeModeExecutable(),
    args: [],
    env: { ELECTRON_RUN_AS_NODE: '1' }
  }
  const inheritShellEnv = options.inheritShellEnv ?? ((): boolean => true)
  const shellEnv = options.shellEnv ?? resolveShellEnvOnce
  const loginPath = options.loginPath ?? resolveLoginPathOnce
  const assertPnpmProfile = options.assertPnpmProfile
    ? (profileDir: string, entry: string) =>
        assertPluginPnpmProfile(options.assertPnpmProfile, profileDir, entry)
    : undefined
  const stateStore = createPluginStateCoordinator(
    options.stateStore ?? createPluginStateStore(options.dataRoot)
  )
  const updatePolicy = createPluginUpdatePolicy(stateStore)
  const pluginOperations = createPluginOperations(
    options.operationDataRoot === null ? undefined : (options.operationDataRoot ?? options.dataRoot)
  )
  /** 检查状态落盘（合并逻辑见 plugin-check-state）。 */
  const checkStateWriter = createCheckStateWriter(stateStore)
  const bundleStore = options.bundleStore ?? createProfileBundleStore()
  /**
   * profile 清单缓存（判据见 plugin-inventory-cache）。写路径在前后显式作废，
   * 因此本进程发起的任何 profile 变更都不会被旧清单顶替。
   */
  const inventory = createProfileInventoryCache({
    profileDir: profileKey,
    fingerprint: fingerprintOf,
    busy: (dir) => pluginOperations.busy(dir),
    load: loadInventory
  })
  /** 改加载清单同样会改写 package.json：写完立即作废清单缓存。 */
  const profileBundleWriter: ProfileBundleStore = {
    read: (dir) => bundleStore.read(dir),
    async setEnabled(dir, name, enabled, insertAt) {
      const bundles = await bundleStore.setEnabled(dir, name, enabled, insertAt)
      // 调用方可能传未规范化的目录（软链路径）：按缓存键的同一口径作废。
      inventory.invalidate(canonicalProfilePath(dir))
      return bundles
    }
  }
  /** dsh 可执行入口解析（判据见 plugin-dsh-entry）。 */
  const resolveDshEntry = createDshEntryResolver({
    installer: options.installer,
    ...(options.pathProbe ? { pathProbe: options.pathProbe } : {})
  })
  /** profile 写锁预检：dsh 的 atomic-write 可能留下 0 字节死锁，先挪走再发命令（见 profile-lock）。 */
  const profileLock = createProfileLockGuard({ dataRoot: options.dataRoot })
  /** 插件命令执行（构造 + 转发 + 脱敏报错，见 plugin-command）。 */
  const commands = createPluginCommandRunner({
    run,
    homeAndProfile,
    resolveNode,
    nodeInvocation,
    ...(options.pnpmBinDir ? { pnpmBinDir: options.pnpmBinDir } : {}),
    ...(options.nodeFallbackBinDir ? { nodeFallbackBinDir: options.nodeFallbackBinDir } : {}),
    ...(assertPnpmProfile ? { assertPnpmProfile } : {}),
    inheritShellEnv,
    shellEnv,
    loginPath,
    prepareProfile: (target) => profileLock.ensureClear(target).then(() => undefined)
  })
  const { runPlugin } = commands
  const runManagedPlugin: PluginManagedCommandRunner['runManagedPlugin'] = options.runManagedPlugin
    ? async (instance, args, entry, registry, commandOptions) => {
        if (pluginCommandMutatesPackages(args, commandOptions?.ignoreScripts))
          await assertPnpmProfile?.(profileKey(instance), entry.entry)
        inventory.invalidate(profileKey(instance))
        try {
          return await options.runManagedPlugin!(instance, args, entry, registry, commandOptions)
        } finally {
          inventory.invalidate(profileKey(instance))
        }
      }
    : async (instance, args, entry, registry, commandOptions) => {
        inventory.invalidate(profileKey(instance))
        try {
          return await commands.runManagedPlugin(instance, args, entry, registry, commandOptions)
        } finally {
          inventory.invalidate(profileKey(instance))
        }
      }
  const supportsManagedProbe = options.supportsManagedProbe ?? commands.supportsManagedProbe
  const packageInfoFetchers = options.packageInfoFetchers ?? createPackageInfoFetchers()
  /** 未显式指定安装源时的默认档位（由设置项注入；缺省国内镜像）。 */
  const defaultRegistry =
    options.defaultRegistry ?? ((): PluginRegistryOption => DEFAULT_PLUGIN_REGISTRY)
  const versionCatalog = createPluginVersionCatalogReader({ runPlugin })
  /** 安全检查器与开关：单测未注入时关闭，生产装配由 create-runtime 注入。 */
  const securityChecker = options.securityChecker ?? null
  const securityEnabled = options.securityEnabled ?? ((): boolean => false)
  const artifactPreparer =
    options.artifactPreparer ??
    createPluginArtifactPreparer({
      dataRoot: options.dataRoot,
      ...(securityChecker ? { checker: securityChecker } : {})
    })
  const prepareRuntime =
    options.prepareRuntime ??
    (async () => {
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.runtime.unknown'))
    })
  const acquireProfile = options.acquireProfile
  const liveOptions = { assertPnpmProfile }
  const executeLive: ReturnType<typeof createLivePluginExecutor> = options.executeLive
    ? async (request, control) => {
        await request.lease.assertCurrent()
        if (assertPnpmProfile) {
          if (!request.entry)
            throw rejectPluginLease({
              reason: 'entry',
              check: 'live-entry-missing',
              evidence: { profile: request.lease.profileDir }
            })
          await assertPnpmProfile(request.lease.profileDir, request.entry)
        }
        inventory.invalidate(request.lease.profileDir)
        try {
          return await options.executeLive!(request, control)
        } finally {
          inventory.invalidate(request.lease.profileDir)
        }
      }
    : createLivePluginExecutor(liveOptions)
  const executeLiveAuxiliary: ReturnType<typeof createLivePluginAuxiliaryExecutor> =
    options.executeLiveAuxiliary
      ? async (request, control) => {
          await request.lease.assertCurrent()
          if (assertPnpmProfile) {
            if (!request.entry)
              throw rejectPluginLease({
                reason: 'entry',
                check: 'live-entry-missing',
                evidence: { profile: request.lease.profileDir }
              })
            await assertPnpmProfile(request.lease.profileDir, request.entry)
          }
          inventory.invalidate(request.lease.profileDir)
          try {
            return await options.executeLiveAuxiliary!(request, control)
          } finally {
            inventory.invalidate(request.lease.profileDir)
          }
        }
      : createLivePluginAuxiliaryExecutor(liveOptions)
  const updateCore = createPluginUpdateExecutor({
    profileDir: profileKey,
    bundleStore: profileBundleWriter,
    readManifest,
    listPlugins,
    runPlugin,
    runManagedPlugin,
    supportsManagedProbe,
    prepareArtifact: (input) => artifactPreparer.prepare(input),
    guardSecurity,
    assertUnlocked,
    assertContext: assertRequestContext,
    prepareRuntime,
    acquireProfile,
    assertPnpmProfile,
    executeLive,
    clearCheck: async (instance, name, _version, registry) => {
      const resolved = await resolveDshEntry(instance)
      const published = await resolveInstalledPublished(instance, name, resolved, registry).catch(
        () => null
      )
      await checkStateWriter.syncCheckAfterUpgrade(instance.id, name, published)
    },
    installedRegistry: async (instance, name, resolved, fallback) => {
      const { dependencies } = await inventory.read(instance, resolved)
      const source = dependencies[name]?.resolved
      if (typeof source === 'string') {
        try {
          const host = new URL(source).hostname
          if (host === 'registry.npmjs.org') return 'npmjs'
          if (host === 'registry.npmmirror.com') return 'npmmirror'
        } catch {
          /* 非 URL 的旧 pnpm 记录无法确认 registry。 */
        }
      }
      const state = await stateStore.read(instance.id)
      const remembered = state.updates[name]?.catalog?.registry
      if (remembered === fallback) return fallback
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.update.previousSourceUnknown')
      )
    }
  })
  const updateExecutor: ReturnType<typeof createPluginUpdateExecutor> = async (
    request,
    control
  ) => {
    // 准备区尚未切换依赖，先保留稳定清单供活动写期间的只读展示。
    await upgradeConfirmations
      .rememberInventory(request.instance, request.entry)
      .catch(() => undefined)
    const result = await updateCore(request, control)
    // profile 写窗口尚未释放，后续任务看到的是这次完成后的稳定清单。
    await upgradeConfirmations
      .rememberInventory(request.instance, request.entry)
      .catch(() => undefined)
    return result
  }

  /** 升级前依赖解析预检：失败时拒绝升级，现有版本与 profile 清单、锁文件保持不变。 */
  const preflightPlugin = options.pnpmPreflight
    ? createPluginPreflight({
        invocation: options.pnpmPreflight,
        run: options.preflightRun ?? execFileResult,
        ...(options.preflightTimeoutMs === undefined
          ? {}
          : { timeoutMs: options.preflightTimeoutMs })
      })
    : undefined
  async function preflightUpgrade(
    instance: LocalInstance,
    spec: string,
    registry: PluginRegistryOption,
    signal: AbortSignal
  ): Promise<void> {
    if (!preflightPlugin) return
    const { home, profile } = homeAndProfile(instance)
    try {
      await preflightPlugin({
        profileDir: join(home, 'profiles', profile),
        spec,
        registry: pluginRegistryUrl(registry),
        signal
      })
    } catch (error) {
      if (error instanceof PluginPreflightError)
        throw new InstanceStoreError('invalid-state', preflightFailureMessage(error, registry))
      throw error
    }
  }

  /**
   * 在飞检查的插件名（实例 id → 名字集合）。检查在后台跑到结束（用户切走也不中止），
   * 渲染层回来时据此重新显示「检查中…」。
   */
  const inFlightChecks = new Map<string, Set<string>>()

  /** registry 元数据读取（peer / 发布时间 / 仓库地址）；命令执行与默认安装源由这里注入。 */
  const registryMeta = createRegistryMetadataReader({
    runPlugin,
    defaultRegistry,
    isRegistryNotFound
  })
  /** npm 安装目标规划（见 plugin-install-plan）；peer 判据已移到 peer-compatibility。 */
  const planNpmInstall = createInstallPlanResolver({
    resolveDshEntry,
    listPlugins,
    runPlugin,
    viewVersionMeta: (instance, name, version, resolved, registry) =>
      registryMeta.viewVersionMeta(instance, name, version, resolved, registry)
  })
  const upgradeConfirmations = createPluginUpgradeConfirmations({
    operations: pluginOperations,
    profile: profileKey,
    context: contextIdentity,
    resolveEntry: resolveDshEntry,
    list: (instance, entry, locale = 'zh') => listPlugins(instance, locale, entry),
    plan: planNpmInstall,
    security: (instance, spec, registry) =>
      securityCheck(instance, spec, { registry, refresh: true }),
    cachedSecurity: (spec, registry, inventory) => {
      if (!securityChecker || !securityEnabled())
        return Promise.resolve(disabledSecurityReport(spec))
      return securityChecker.check({
        spec,
        registry,
        refresh: true,
        installed: inventory.map(({ name, version }) => ({ name, version }))
      })
    },
    artifact: (name, version, registry, signal) =>
      artifactPreparer.prepare({ name, version, registry, signal }),
    assertContext: assertRequestContext,
    assertUnlocked,
    assertVersionUnlocked,
    execute: updateExecutor,
    preflight: preflightUpgrade
  })

  /** 实例的 DSH_HOME 与 profile（与启动路径同一推导）。 */
  function homeAndProfile(instance: LocalInstance): { home: string; profile: string } {
    const home = instance.useDefaultSpace
      ? join(homeDir(), '.dsh')
      : join(options.dataRoot, 'homes', instance.id)
    return { home, profile: instance.profile ?? defaultProfile }
  }

  function profileKey(instance: LocalInstance): string {
    const { home, profile } = homeAndProfile(instance)
    const path = join(home, 'profiles', profile)
    return canonicalProfilePath(path)
  }

  function contextIdentity(instance: LocalInstance): string {
    // `runCommand` 是 Hub 自己回写的启动命令展示串（见 runtime-writeback），运行状态写入
    // 会改它；把它算进身份会让「实例刚跑起来」被误判成配置变更。真正的入口变更由
    // resolveDshEntry 的 entry/version 复核覆盖。
    return JSON.stringify({
      profile: profileKey(instance),
      useDefaultSpace: instance.useDefaultSpace,
      launcher: instance.launcher
    })
  }

  async function assertRequestContext(
    instance: LocalInstance,
    entry: { entry: string; version: string }
  ): Promise<void> {
    const current = options.getCurrentInstance
      ? await options.getCurrentInstance(instance.id)
      : instance
    if (!current || contextIdentity(current) !== contextIdentity(instance))
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.runtime.contextChanged')
      )
    const currentEntry = await resolveDshEntry(current)
    if (currentEntry.entry !== entry.entry || currentEntry.version !== entry.version)
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.runtime.contextChanged')
      )
  }

  async function packageIdentities(
    instance: LocalInstance,
    entry: { entry: string; version: string },
    known?: ProfileInventory
  ): Promise<Map<string, string>> {
    const { dependencies } = known ?? (await inventory.read(instance, entry))
    const rows = await Promise.all(
      Object.entries(dependencies).map(async ([name, item]) => {
        const file = await stat(
          join(profileKey(instance), 'node_modules', ...name.split('/'), 'package.json')
        ).catch(() => null)
        return [
          name,
          JSON.stringify({
            from: item.from,
            version: item.version,
            resolved: item.resolved,
            path: item.path,
            file: file ? [file.dev, file.ino, file.size, file.mtimeMs] : null
          })
        ] as const
      })
    )
    return new Map(rows)
  }

  /**
   * 已确认失败后把 Hub 预先去掉的启用项放回去。
   *
   * 只有原包身份与运行前完全一致、且 profile 未被隔离时才恢复：包内容已变或结果未知时
   * 保持停用（宁可不加载，也不把不确定的内容写回加载清单），并在错误里说明需要人工恢复。
   */
  async function restoreEnabledAfterFailure(
    instance: LocalInstance,
    entry: { entry: string; version: string },
    plugin: PluginInfo,
    previousIdentity: string | undefined,
    error: unknown
  ): Promise<void> {
    if (plugin.enabled !== true) return
    const profile = profileKey(instance)
    if (isManagedProfileQuarantined(profile)) return
    const unchanged =
      previousIdentity !== undefined &&
      (await packageIdentities(instance, entry)).get(plugin.name) === previousIdentity
    if (unchanged) {
      await profileBundleWriter.setEnabled(profile, plugin.name, true)
      return
    }
    if (error instanceof Error)
      error.message = `${error.message} ${pluginMessage('main.plugin.update.enableRestoreManual')}`
  }

  /** profile 目录的内容指纹：依赖或加载清单的任何变更都会改写这两个文件。 */
  async function fingerprintOf(dir: string): Promise<string> {
    const contents = await Promise.all(
      ['package.json', 'pnpm-lock.yaml'].map((name) =>
        readFile(join(dir, name)).catch(() => Buffer.alloc(0))
      )
    )
    return createHash('sha256')
      .update(contents[0] ?? '')
      .update('\0')
      .update(contents[1] ?? '')
      .digest('hex')
  }

  async function profileFingerprint(instance: LocalInstance): Promise<string> {
    return fingerprintOf(profileKey(instance))
  }

  async function assertUnlocked(instance: LocalInstance, name: string): Promise<void> {
    if (isManagedProfileQuarantined(profileKey(instance)))
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.operation.quarantined')
      )
    await assertVersionUnlocked(instance, name)
  }

  /** 只读确认快照可基于稳定清单生成；执行前仍会经过含隔离检查的完整闸门。 */
  async function assertVersionUnlocked(instance: LocalInstance, name: string): Promise<void> {
    const locks = await updatePolicy.getLocks(instance.id)
    if (Object.hasOwn(locks, name))
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.catalog.locked'))
  }

  async function readVersionCatalog(
    instance: LocalInstance,
    name: string,
    registry: PluginRegistryOption
  ): Promise<PluginVersionCatalog> {
    await assertUnlocked(instance, name)
    if (pluginOperations.busy(profileKey(instance)))
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.catalog.busy'))
    const resolved = await resolveDshEntry(instance)
    // 指纹先于清单取：清单读取与目录读取都落在同一份 profile 内容上，否则按「检查期间已变更」拒绝。
    const fingerprint = await profileFingerprint(instance)
    const beforePlugins = await listPlugins(instance, 'zh', resolved)
    const current = beforePlugins.find((item) => item.name === name)
    if (!current)
      throw new InstanceStoreError(
        'not-found',
        pluginMessage('main.plugin.catalog.notInstalled', { name })
      )
    if (!current.updateCheckable)
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.catalog.sourceManaged')
      )
    const catalog = await versionCatalog.read(instance, current, resolved, registry)
    await assertUnlocked(instance, name)
    const finalEntry = await resolveDshEntry(instance)
    await assertRequestContext(instance, resolved)
    // 目录读取期间 profile 未变（指纹与 dsh 入口一致）时，清单必然与读取前相同：不再重跑
    // `list --json`，直接复用读取前的清单。任一判据不成立即按「检查期间已变更」拒绝。
    if (
      pluginOperations.busy(profileKey(instance)) ||
      finalEntry.version !== resolved.version ||
      (await profileFingerprint(instance)) !== fingerprint
    )
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.catalog.changedDuringCheck')
      )
    if (pluginOperations.busy(profileKey(instance)))
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.catalog.changedDuringCheck')
      )
    upgradeConfirmations.rememberCatalog(instance, resolved, beforePlugins, catalog)
    return catalog
  }

  /** 标记某插件开始检查；返回结束标记函数（务必在 finally 调用）。 */
  function markChecking(instanceId: string, name: string): () => void {
    const set = inFlightChecks.get(instanceId) ?? new Set<string>()
    set.add(name)
    inFlightChecks.set(instanceId, set)
    return () => {
      set.delete(name)
      if (set.size === 0) inFlightChecks.delete(instanceId)
    }
  }

  /**
   * 启用前按「将执行命令的 dsh 版本」评估插件 peer 兼容性；不兼容时先授予精确版本豁免
   * （`dsh plugin allow-version <name>@<version> --dsh-version <runtime> --accept-risk`），
   * 否则 dsh 会在启动/热更新时拒绝加载该插件。
   *
   * 两个版本都必须与 dsh 自己的判据一致：`--dsh-version` 取实际执行命令的副本
   * （resolveDshEntry，dsh 按自身版本校验），插件版本取 manifest 的 `version`
   * （dsh 加载时按 manifest 身份 `name@version` 匹配豁免；列表里的版本在 file:/link:
   * 安装下可能是路径）。授予失败抛错（调用方不改加载清单）；兼容返回 null。
   */
  async function grantEnableExemption(
    instance: LocalInstance,
    profileDir: string,
    name: string,
    listedVersion: string,
    resolved: { entry: string; version: string }
  ): Promise<{ pluginVersion: string; dshVersion: string } | null> {
    // 与 reconcileRuntime 同源：读 profile 顶层 node_modules 里插件自身的 manifest。
    const manifest = readManifest(join(profileDir, 'node_modules', ...name.split('/')))
    const peers = manifest?.peerDependencies ?? {}
    if (Object.keys(evaluateDshPeers(peers, resolved.version)).length === 0) return null
    const pluginVersion = manifest?.version ?? listedVersion
    await runPlugin(
      instance,
      [
        'allow-version',
        `${name}@${pluginVersion}`,
        '--dsh-version',
        resolved.version,
        '--accept-risk'
      ],
      resolved
    )
    return { pluginVersion, dshVersion: resolved.version }
  }

  /**
   * 取该插件已装版本在注册表里的发布时间快照；读不到已装版本或 registry 未收录该版本时返回 null。
   * 与 check 同口径：发布时间取 view 的 time 映射中「已装版本」那一项。
   */
  async function resolveInstalledPublished(
    instance: LocalInstance,
    name: string,
    resolved: { entry: string; version: string },
    registry: PluginRegistryOption = defaultRegistry()
  ): Promise<PluginPublishedSnapshot | null> {
    const plugins = await listPlugins(instance, 'zh', resolved)
    const installed = plugins.find((plugin) => plugin.name === name)?.version
    if (installed === undefined || installed === '—') return null
    const result = await runPlugin(instance, ['view', name, 'time', '--json'], resolved, registry)
    const at = publishedTimeMap(result.stdout)?.[installed]
    return typeof at === 'string' && at !== '' ? { version: installed, at } : null
  }

  /**
   * 运行中的 Host 是否有 HMR：先看 profile 与 home 两层 patch 是否显式关闭（用户自己写的配置，
   * 见 profile-hmr），否则按 profile 名 / web-app bundle 的启发式判断。
   */
  async function hmrAvailable(
    instance: LocalInstance,
    profileDir: string,
    bundles: readonly string[] | null
  ): Promise<boolean> {
    const { home, profile } = homeAndProfile(instance)
    if (await userLayerDisablesHmr(profileDir, home)) return false
    return profileHasHmr(profile, bundles)
  }

  /** 判定一个包名当前是否含 host 半（改动后决定是否提醒重启）。 */
  async function hostSideOf(
    instance: LocalInstance,
    name: string,
    resolved: { entry: string; version: string }
  ): Promise<boolean> {
    // 顶层 node_modules 读得到包清单时直接判定（与 infoFromPath 同一判据）：省掉一次 `list --json`。
    const manifest = readManifest(join(profileKey(instance), 'node_modules', ...name.split('/')))
    if (manifest !== null) {
      const patch = manifest.dsh?.bundle?.patch
      return typeof patch === 'string' && patch !== ''
    }
    const plugins = await listPlugins(instance, 'zh', resolved)
    return plugins.find((plugin) => plugin.name === name)?.hasHostSide ?? false
  }

  async function listPlugins(
    instance: LocalInstance,
    locale: PluginLocale,
    resolved: { entry: string; version: string }
  ): Promise<PluginInfo[]> {
    return assemblePlugins(instance, locale, await inventory.read(instance, resolved))
  }

  /** 按已读到的清单装配各插件信息（读各插件 manifest / icon / locale，不走缓存）。 */
  function assemblePlugins(
    instance: LocalInstance,
    locale: PluginLocale,
    snapshot: ProfileInventory
  ): PluginInfo[] {
    const { dependencies, bundles } = snapshot
    // profile 顶层 node_modules：list --json 的 path 字段在 pnpm 布局下可能指向 .pnpm 虚拟 store，
    // scoped 包（@scope/name）在其中的 <scope>/<name> 子目录不存在；顶层软链才是可靠读取位置。
    const { home, profile } = homeAndProfile(instance)
    const profileNodeModules = join(home, 'profiles', profile, 'node_modules')
    return Object.entries(dependencies)
      .map(([name, entry]) => infoFromPath(name, entry, profileNodeModules, locale, bundles))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 起一次 `list --json` 子进程取原始依赖映射与加载清单（缓存未命中时由缓存调用）。 */
  async function loadInventory(
    instance: LocalInstance,
    resolved: { entry: string; version: string }
  ): Promise<ProfileInventory> {
    const result = await runPlugin(instance, ['list', '--json'], resolved, undefined, {
      timeoutMs: PLUGIN_LIST_TIMEOUT_MS
    })
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout || '[]')
    } catch {
      throw new Error('无法解析插件列表输出')
    }
    const first = Array.isArray(parsed) ? (parsed[0] as ProfileListEntry | undefined) : undefined
    const { home, profile } = homeAndProfile(instance)
    // 加载清单决定「启用/禁用」状态；清单读不到（profile 尚未初始化）时按「未知」处理，
    // 由 infoFromPath 视作启用，避免把全部插件误显示为已禁用。
    const bundles = (await bundleStore.read(join(home, 'profiles', profile)))?.bundles ?? null
    const dependencies: Record<string, ProfileDependencyEntry> = first?.dependencies ?? {}
    return { dependencies, bundles }
  }

  /** 安全检查：设置关闭/未注入时返回 disabled；已装列表只用于名称仿冒与升级发布者对比。 */
  async function securityCheck(
    instance: LocalInstance,
    spec: string,
    options: PluginSecurityOptions = {}
  ): Promise<PluginSecurityReport> {
    if (securityChecker === null || !securityEnabled()) return disabledSecurityReport(spec)
    const registry = options.registry ?? defaultRegistry()
    let installed: Array<{ name: string; version: string }> = []
    try {
      const resolved = await resolveDshEntry(instance)
      installed = (await listPlugins(instance, 'zh', resolved)).map((plugin) => ({
        name: plugin.name,
        version: plugin.version
      }))
    } catch {
      // 列表读不到（实例未初始化/profile 未就绪）不影响 npm 检查；名称仿冒与发布者对比降级。
    }
    return securityChecker.check({
      spec,
      registry,
      installed,
      ...(options.refresh === true ? { refresh: true } : {})
    })
  }

  /**
   * 安装/升级前闸门：结构性失败（包体与元数据不符）始终拒绝；其余结论，包括
   * 启发式规则给出的 blocked，都要求用户显式确认后放行。
   * 复用 securityCheck 的 10 分钟缓存，确认后再次安装不会重复打网络。
   */
  async function guardSecurity(
    instance: LocalInstance,
    spec: string,
    registry: PluginRegistryOption,
    acknowledged: boolean
  ): Promise<PluginSecurityReport> {
    const report = await securityCheck(instance, spec, { registry })
    if (report.verdict === 'disabled' || report.verdict === 'pass') return report
    if (securityHardBlocked(report)) {
      const codes = report.checks
        .filter((check) => check.level === 'danger' || check.level === 'blocked')
        .map((check) => check.code)
        .slice(0, 3)
      throw new InstanceStoreError(
        'invalid-state',
        `安全检查未通过${codes.length > 0 ? `（${codes.join('、')}）` : ''}，已阻止安装`
      )
    }
    if (securityNeedsAcknowledgement(report) && !acknowledged) {
      throw new InstanceStoreError(
        'invalid-state',
        '安全检查需要确认：请查看检查结果并点击「仍要安装」'
      )
    }
    return report
  }

  async function applyEnabled(
    instance: LocalInstance,
    profileDir: string,
    name: string,
    enabled: boolean,
    known?: { resolved?: { entry: string; version: string }; plugins?: PluginInfo[] }
  ): Promise<PluginEnableResult> {
    const profileBundles = await bundleStore.read(profileDir)
    const bundles = profileBundles?.bundles ?? []
    if (profileBundles !== null && !profileBundles.dependencies.includes(name)) {
      throw new InstanceStoreError('not-found', `插件未安装：${name}`)
    }
    const resolved = known?.resolved ?? (await resolveDshEntry(instance))
    const plugins = known?.plugins ?? (await listPlugins(instance, 'zh', resolved))
    const target = plugins.find((plugin) => plugin.name === name)
    // 只有含 host 半的插件由 bundles 控制；纯 client 插件随宿主 bundle 加载，禁不掉。
    if (target === undefined || !target.hasHostSide) {
      throw new InstanceStoreError('invalid-input', '该插件不含 host 半，无法单独禁用')
    }
    const exemption = enabled
      ? await grantEnableExemption(instance, profileDir, name, target.version, resolved)
      : null

    const state = await stateStore.read(instance.id)
    const bundleIndex = { ...state.bundleIndex }
    let insertAt: number | undefined
    if (enabled) {
      insertAt = bundleIndex[name]
    } else {
      const at = bundles.indexOf(name)
      if (at >= 0) bundleIndex[name] = at
    }
    await profileBundleWriter.setEnabled(profileDir, name, enabled, insertAt)
    // 手动重新启用后不再是「待处理」的自动禁用项：状态与界面提示条同步清除该插件。
    await stateStore
      .update(instance.id, (latest) => ({
        ...latest,
        bundleIndex: { ...latest.bundleIndex, ...bundleIndex },
        autoDisabled: enabled
          ? latest.autoDisabled.filter((item) => item.name !== name)
          : latest.autoDisabled
      }))
      .catch((error: unknown) => console.error('[plugin] 写入插件检查状态失败：', error))
    // 启用/禁用走 dsh 的默认规则：有 HMR 即热生效，否则需重启。
    const hmr = await hmrAvailable(instance, profileDir, bundles)
    return { name, enabled, application: defaultApplication(hmr), exemptionGranted: exemption }
  }

  return {
    async listVersions(instance, name, options = {}) {
      return readVersionCatalog(instance, name, options.registry ?? defaultRegistry())
    },
    async setVersionLocked(instance, name, locked) {
      return pluginOperations.withProfile(profileKey(instance), async () => {
        if (!locked) {
          await updatePolicy.setLocked(instance.id, name, null)
          return null
        }
        const resolved = await resolveDshEntry(instance)
        const current = (await listPlugins(instance, 'zh', resolved)).find(
          (item) => item.name === name
        )
        if (!current)
          throw new InstanceStoreError(
            'not-found',
            pluginMessage('main.plugin.catalog.notInstalled', { name })
          )
        if (locked && !current.updateCheckable)
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.catalog.sourceNoLock')
          )
        await updatePolicy.setLocked(instance.id, name, locked ? current.version : null)
        const locks = await updatePolicy.getLocks(instance.id)
        return Object.hasOwn(locks, name) ? (locks[name] ?? null) : null
      })
    },
    async operations(instance) {
      return pluginOperations.list(instance.id)
    },
    async cancelOperation(instance, operationId) {
      return upgradeConfirmations.cancel(instance.id, operationId)
    },
    previewUpgradeQueueApproval(instance, name, version, options = {}) {
      return upgradeConfirmations.preview(
        instance,
        name,
        version,
        options.registry ?? defaultRegistry(),
        options
      )
    },
    enqueueUpgrade(instance, input) {
      return upgradeConfirmations.enqueue(instance, input)
    },
    async resumeUpgradeQueue(instance) {
      await upgradeConfirmations.resume(profileKey(instance))
      return pluginOperations.list(instance.id)
    },
    stopUpgradeQueueAdmission: upgradeConfirmations.stop,
    drainUpgradeQueues: upgradeConfirmations.drain,
    async securityCheck(instance, spec, options = {}): Promise<PluginSecurityReport> {
      return securityCheck(instance, spec, options)
    },

    async list(instance, locale = 'zh'): Promise<PluginInfo[]> {
      const resolved = await resolveDshEntry(instance)
      const plugins = await upgradeConfirmations.inventory(instance, resolved, locale)
      const state = await stateStore.read(instance.id)
      // 回填已装版本的发布时间：只认版本号与当前已装版本一致的快照——升级换版本后旧快照不再匹配，
      // 该字段回到「未获取」，直到下次检查写入新版本的发布时间。不查 npm 的插件没有快照可回填。
      return plugins.map((plugin) => {
        const snapshot = plugin.updateCheckable ? state.published[plugin.name] : undefined
        return {
          ...plugin,
          publishedAt: snapshot?.version === plugin.version ? snapshot.at : null,
          versionLock: Object.hasOwn(state.versionLocks, plugin.name)
            ? state.versionLocks[plugin.name]
            : null
        }
      })
    },

    async check(instance, name): Promise<PluginUpdateCheck> {
      await assertUnlocked(instance, name)
      if (inFlightChecks.get(instance.id)?.has(name))
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.catalog.checking'))
      const revision = stateStore.revision(instance.id, name)
      const done = markChecking(instance.id, name)
      try {
        const catalog = await readVersionCatalog(instance, name, defaultRegistry())
        if (stateStore.revision(instance.id, name) !== revision)
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.catalog.policyChanged')
          )
        const selected =
          catalog.versions.find((item) => item.version === catalog.recommended) ??
          catalog.versions[0]
        const latest = selected?.version ?? catalog.current
        const compatible = selected === undefined || selected.compatible === true
        const dshPeer = selected?.dshPeer ?? null
        const dshVersion = catalog.dshVersion
        const publishedAt = catalog.publishedAt
        const hasUpdate = catalog.versions.length > 0
        await checkStateWriter.persistCheck(
          instance.id,
          name,
          hasUpdate
            ? { current: catalog.current, latest, compatible, dshPeer, dshVersion, catalog }
            : null,
          publishedAt !== null ? { version: catalog.current, at: publishedAt } : null,
          revision
        )
        await assertUnlocked(instance, name)
        return {
          name,
          current: catalog.current,
          latest,
          hasUpdate,
          compatible,
          dshPeer,
          dshVersion,
          publishedAt,
          catalog
        }
      } finally {
        done()
      }
    },
    profileWindow(instance): PluginProfileWindowState {
      return profileWindowState(profileKey(instance))
    },

    async checkState(instance): Promise<PluginCheckSnapshot> {
      const state = await stateStore.read(instance.id)
      return {
        lastCheckedAt: state.lastCheckedAt,
        updates: state.updates,
        checking: [...(inFlightChecks.get(instance.id) ?? [])],
        autoDisabled: state.autoDisabled,
        versionLocks: state.versionLocks
      }
    },

    async setEnabled(instance, name, enabled): Promise<PluginEnableResult> {
      if (isManagedProfileQuarantined(profileKey(instance)))
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.quarantined')
        )
      const { home, profile } = homeAndProfile(instance)
      return pluginOperations.withProfile(profileKey(instance), () =>
        applyEnabled(instance, join(home, 'profiles', profile), name, enabled)
      )
    },

    async reconcileRuntime(instance, runtimeVersion): Promise<RuntimeReconcileResult> {
      const state = await stateStore.read(instance.id)
      if (state.runtimeVersion === runtimeVersion) return { checked: false, disabled: [] }

      const { home, profile } = homeAndProfile(instance)
      const profileDir = join(home, 'profiles', profile)
      const profileBundles = await bundleStore.read(profileDir)
      // profile 尚未初始化（实例从未真正启动过）：只记下版本，不做判定。
      if (profileBundles === null) {
        await stateStore
          .update(instance.id, (latest) => ({ ...latest, runtimeVersion, autoDisabled: [] }))
          .catch((error: unknown) => console.error('[plugin] 写入插件检查状态失败：', error))
        return { checked: false, disabled: [] }
      }

      const profileNodeModules = join(profileDir, 'node_modules')
      const bundleIndex = { ...state.bundleIndex }
      const disabled: AutoDisabledPlugin[] = []
      for (const name of profileBundles.dependencies) {
        if (!profileBundles.bundles.includes(name)) continue
        const manifestDir = join(profileNodeModules, ...name.split('/'))
        const manifest = readManifest(manifestDir)
        const patch = manifest?.dsh?.bundle?.patch
        // 只核对由 bundles 加载的 host 半插件（纯 client 插件不由清单控制）。
        if (manifest === null || typeof patch !== 'string' || patch === '') continue
        const peers = manifest.peerDependencies ?? {}
        if (Object.keys(evaluateDshPeers(peers, runtimeVersion)).length === 0) continue
        const at = profileBundles.bundles.indexOf(name)
        if (at >= 0) bundleIndex[name] = at
        try {
          await profileBundleWriter.setEnabled(profileDir, name, false)
        } catch (error) {
          // 单个插件写失败（例如锁竞争）不影响其它插件，也不阻断实例启动。
          console.error('[plugin] 自动禁用不兼容插件失败：', name, error)
          continue
        }
        disabled.push({ name, version: manifest.version ?? '—', dshVersion: runtimeVersion })
      }

      await stateStore
        .update(instance.id, (latest) => ({
          ...latest,
          runtimeVersion,
          bundleIndex: { ...latest.bundleIndex, ...bundleIndex },
          autoDisabled: disabled
        }))
        .catch((error: unknown) => console.error('[plugin] 写入插件检查状态失败：', error))
      return { checked: true, disabled }
    },

    async resolveInstall(instance, spec, options = {}): Promise<PluginInstallPlan> {
      const input = spec.trim()
      const kind = classifyPluginSpec(input)
      // github/file：不联网也不读盘，目标版本与兼容性都无从判定（null），只规范化展示来源。
      if (kind !== 'npm') {
        return {
          installSpec: input,
          input,
          kind,
          packageName: null,
          targetVersion: null,
          latestVersion: null,
          versionSource: 'none',
          publishedAt: null,
          dshPeer: null,
          dshVersion: null,
          compatible: null,
          installedVersion: null
        }
      }

      const registry = options.registry ?? defaultRegistry()
      return planNpmInstall(instance, input, registry)
    },

    async packageInfo(instance, name, version): Promise<PluginPackageInfo> {
      const resolved = await resolveDshEntry(instance)
      const fallbackPageUrl = npmUrlFrom(name)
      // 仓库地址与下载量互不依赖，并发取；两者取不到都按「没有」处理，不影响安装确认。
      const [downloads, repoUrl] = await Promise.all([
        packageInfoFetchers.fetchDownloads(name),
        pluginOperations.busy(profileKey(instance))
          ? Promise.resolve(upgradeConfirmations.repository(instance, name, version)).then(
              async (cached) => {
                if (cached) return cached
                const registry = defaultRegistry()
                return (
                  (
                    await fetchVersionManifest(
                      options.registryMetadataFetcher ?? createRegistryArtifactFetcher(registry),
                      registry,
                      name,
                      version
                    ).catch(() => null)
                  )?.repositoryUrl ?? null
                )
              }
            )
          : upgradeConfirmations.withMetadataWindow(instance, () =>
              registryMeta.resolveRepositoryUrl(instance, name, version, resolved)
            )
      ])
      const releaseNotes =
        repoUrl === null
          ? { text: null, source: 'none' as const, pageUrl: fallbackPageUrl, truncated: false }
          : await packageInfoFetchers.fetchReleaseNotes({ repoUrl, version, fallbackPageUrl })
      return { downloads, releaseNotes }
    },

    async install(instance, spec, options = {}): Promise<PluginMutationResult> {
      const registry = options.registry ?? defaultRegistry()
      const kind = classifyPluginSpec(spec)
      const name = kind === 'npm' ? splitNpmSpec(spec).name : 'source-install'
      const sourceManifest =
        kind === 'file' ? readManifest(resolve(spec.replace(/^file:/i, ''))) : null
      const sourceName = typeof sourceManifest?.name === 'string' ? sourceManifest.name : null
      if (kind === 'npm') await assertUnlocked(instance, name)
      else if (sourceName) await assertUnlocked(instance, sourceName)
      else if (Object.keys(await updatePolicy.getLocks(instance.id)).length > 0)
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.update.sourceIdentityUnknown')
        )
      return pluginOperations.run(
        instance.id,
        profileKey(instance),
        {
          name,
          kind: 'install',
          targetVersion: kind === 'npm' ? splitNpmSpec(spec).requested : null,
          operationId: options.operationId,
          intent: JSON.stringify({
            spec,
            registry,
            cwd: kind === 'file' ? process.cwd() : null,
            enable: options.enable ?? 'preserve',
            securityAcknowledged: options.securityAcknowledged === true,
            compatibilityAcknowledged: options.compatibilityAcknowledged === true
          })
        },
        async (control) => {
          const entry = await resolveDshEntry(instance)
          if (kind === 'npm') {
            const plan = await planNpmInstall(instance, spec, registry)
            if (!plan.targetVersion)
              throw new InstanceStoreError(
                'invalid-state',
                pluginMessage('main.plugin.update.targetUnknown')
              )
            const previous =
              (await listPlugins(instance, 'zh', entry)).find((item) => item.name === name) ?? null
            return updateExecutor(
              {
                instance,
                entry,
                name,
                version: plan.targetVersion,
                registry,
                previous,
                enable: options.enable ?? previous?.enabled ?? true,
                securityAcknowledged: options.securityAcknowledged === true,
                compatibilityAcknowledged: options.compatibilityAcknowledged === true
              },
              control
            )
          }
          const beforeSnapshot = await inventory.read(instance, entry)
          const before = assemblePlugins(instance, 'zh', beforeSnapshot)
          const beforeIdentities = await packageIdentities(instance, entry, beforeSnapshot)
          await assertRequestContext(instance, entry)
          await guardSecurity(instance, spec, registry, options.securityAcknowledged === true)
          const managed = await supportsManagedProbe(instance, entry)
          if (!managed && !acquireProfile)
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.update.sourceManagedRequired')
            )
          control.checkCancelled()
          const lease = await acquireProfile?.(instance)
          const release =
            lease?.release ??
            (await prepareRuntime(instance, false, () =>
              control.setPhase('stopping', pluginMessage('main.plugin.phase.stopping'))
            ))
          try {
            await lease?.assertCurrent()
            await assertPnpmProfile?.(lease?.profileDir ?? profileKey(instance), entry.entry)
            if (lease?.mode === 'live') {
              if (lease.version !== entry.version) {
                throw rejectPluginLease({
                  reason: 'versionMismatch',
                  check: 'live-version-mismatch',
                  instanceId: instance.id,
                  params: { running: lease.version, entry: entry.version },
                  evidence: { running: lease.version, entry: entry.version }
                })
              }
              const sourceVersion = sourceManifest?.version
              return await executeLiveAuxiliary(
                {
                  kind: 'source-install',
                  lease,
                  entry: entry.entry,
                  spec,
                  registry,
                  enable: options.enable,
                  ...(sourceName && sourceVersion && pluginSemver(sourceVersion)
                    ? { expected: { name: sourceName, version: sourceVersion } }
                    : {})
                },
                control
              )
            }
            if (!managed) {
              throw new InstanceStoreError(
                'invalid-state',
                pluginMessage('main.plugin.update.sourceManagedRequired')
              )
            }
            await control.closeCancellation()
            const oldSource = sourceName
              ? before.find((item) => item.name === sourceName)
              : undefined
            const oldSourceIdentity = sourceName ? beforeIdentities.get(sourceName) : undefined
            if (oldSource)
              await profileBundleWriter.setEnabled(profileKey(instance), oldSource.name, false)
            try {
              await control.setPhase(
                'installing',
                pluginMessage('main.plugin.phase.installingSource')
              )
              const sourceVersion = sourceManifest?.version
              await lease?.assertCurrent()
              await runManagedPlugin(
                instance,
                ['add', spec],
                entry,
                registry,
                sourceName && sourceVersion && pluginSemver(sourceVersion)
                  ? { expected: { name: sourceName, version: sourceVersion } }
                  : undefined
              )
              await control.setPhase(
                'validating',
                pluginMessage('main.plugin.phase.validatingSource')
              )
              const afterSnapshot = await inventory.read(instance, entry)
              const plugins = assemblePlugins(instance, 'zh', afterSnapshot)
              const afterIdentities = await packageIdentities(instance, entry, afterSnapshot)
              const changed = plugins.filter(
                (item) => beforeIdentities.get(item.name) !== afterIdentities.get(item.name)
              )
              const installed =
                changed.length === 1
                  ? changed[0]
                  : changed.length === 0 && sourceName
                    ? plugins.find((item) => item.name === sourceName)
                    : undefined
              if (!installed)
                throw new InstanceStoreError(
                  'invalid-state',
                  pluginMessage('main.plugin.update.sourceResultUnknown')
                )
              if (sourceName && installed.name !== sourceName)
                throw new InstanceStoreError(
                  'invalid-state',
                  pluginMessage('main.plugin.update.sourceResultUnknown')
                )
              await profileBundleWriter.setEnabled(profileKey(instance), installed.name, false)
              const manifest = readManifest(
                join(profileKey(instance), 'node_modules', ...installed.name.split('/'))
              )
              if (
                manifest?.name !== installed.name ||
                (manifest.version ?? '—') !== installed.version ||
                !manifest.dsh?.bundle?.patch
              )
                throw new InstanceStoreError(
                  'invalid-state',
                  pluginMessage('main.plugin.update.sourceNoBundle')
                )
              await assertRequestContext(instance, entry)
              const desiredEnabled =
                options.enable ??
                before.find((item) => item.name === installed.name)?.enabled ??
                true
              await control.setPhase(
                'applying',
                pluginMessage(
                  !desiredEnabled
                    ? 'main.plugin.phase.sourceKeepDisabled'
                    : 'main.plugin.phase.sourceEnableNextStart'
                )
              )
              await profileBundleWriter.setEnabled(
                profileKey(instance),
                installed.name,
                desiredEnabled
              )
              return { hasHostSide: installed.hasHostSide, application: 'restart-required' }
            } catch (error) {
              if (error instanceof PnpmProfileAdmissionError) throw error
              if (oldSource)
                await restoreEnabledAfterFailure(
                  instance,
                  entry,
                  oldSource,
                  oldSourceIdentity,
                  error
                )
              throw error
            }
          } finally {
            if (isManagedProfileQuarantined(profileKey(instance)))
              void waitManagedProfileSettled(profileKey(instance)).then(release)
            else release()
          }
        }
      )
    },

    async upgrade(instance, name, version, options = {}): Promise<PluginMutationResult> {
      await assertUnlocked(instance, name)
      const registry = options.registry ?? defaultRegistry()
      return pluginOperations.run(
        instance.id,
        profileKey(instance),
        {
          name,
          kind: 'upgrade',
          targetVersion: version,
          operationId: options.operationId,
          intent: JSON.stringify({
            spec: `${name}@${version}`,
            registry,
            securityAcknowledged: options.securityAcknowledged === true,
            compatibilityAcknowledged: options.compatibilityAcknowledged === true
          })
        },
        async (control) => {
          const entry = await resolveDshEntry(instance)
          const previous = (await listPlugins(instance, 'zh', entry)).find(
            (item) => item.name === name
          )
          if (
            !previous ||
            !pluginSemver(previous.version) ||
            !pluginSemver(version) ||
            comparePluginVersions(version, previous.version) <= 0
          )
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.update.newerRequired')
            )
          await control.setPhase('preparing', pluginMessage('main.plugin.preflight.running'))
          await preflightUpgrade(instance, `${name}@${version}`, registry, control.signal)
          return updateExecutor(
            {
              instance,
              entry,
              name,
              version,
              registry,
              previous,
              enable: previous.enabled !== false,
              securityAcknowledged: options.securityAcknowledged === true,
              compatibilityAcknowledged: options.compatibilityAcknowledged === true
            },
            control
          )
        }
      )
    },

    async remove(instance, name, options = {}): Promise<PluginMutationResult> {
      return pluginOperations.run(
        instance.id,
        profileKey(instance),
        {
          name,
          kind: 'remove',
          targetVersion: null,
          intent: 'user-uninstall',
          operationId: options.operationId
        },
        async (control) => {
          const resolved = await resolveDshEntry(instance)
          const hasHostSide = await hostSideOf(instance, name, resolved)
          const managed = await supportsManagedProbe(instance, resolved)
          if (!managed && !acquireProfile)
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.update.sourceManagedRequired')
            )
          const lease = await acquireProfile?.(instance)
          const release =
            lease?.release ??
            (await prepareRuntime(instance, false, () =>
              control.setPhase('stopping', pluginMessage('main.plugin.phase.stopping'))
            ))
          try {
            await lease?.assertCurrent()
            await assertPnpmProfile?.(lease?.profileDir ?? profileKey(instance), resolved.entry)
            if (lease?.mode === 'live') {
              if (lease.version !== resolved.version) {
                throw rejectPluginLease({
                  reason: 'versionMismatch',
                  check: 'live-version-mismatch',
                  instanceId: instance.id,
                  params: { running: lease.version, entry: resolved.version },
                  evidence: { running: lease.version, entry: resolved.version }
                })
              }
              const result = await executeLiveAuxiliary(
                {
                  kind: 'remove',
                  lease,
                  entry: resolved.entry,
                  name,
                  hasHostSide
                },
                control
              )
              await checkStateWriter.dropCheck(instance.id, name)
              await updatePolicy.setLocked(instance.id, name, null)
              return result
            }
            if (!managed) {
              throw new InstanceStoreError(
                'invalid-state',
                pluginMessage('main.plugin.update.sourceManagedRequired')
              )
            }
            await control.closeCancellation()
            const beforeSnapshot = await inventory.read(instance, resolved)
            const before = assemblePlugins(instance, 'zh', beforeSnapshot)
            const beforeIdentities = await packageIdentities(instance, resolved, beforeSnapshot)
            const previous = before.find((item) => item.name === name) ?? null
            await profileBundleWriter.setEnabled(profileKey(instance), name, false)
            try {
              await control.setPhase('removing', pluginMessage('main.plugin.phase.removing'))
              await lease?.assertCurrent()
              await runManagedPlugin(instance, ['remove', name], resolved, defaultRegistry())
              if ((await listPlugins(instance, 'zh', resolved)).some((item) => item.name === name))
                throw new InstanceStoreError(
                  'invalid-state',
                  pluginMessage('main.plugin.update.installedMismatch')
                )
              await checkStateWriter.dropCheck(instance.id, name)
              await updatePolicy.setLocked(instance.id, name, null)
              return { hasHostSide, application: 'restart-required' }
            } catch (error) {
              if (error instanceof PnpmProfileAdmissionError) throw error
              if (previous)
                await restoreEnabledAfterFailure(
                  instance,
                  resolved,
                  previous,
                  beforeIdentities.get(name),
                  error
                )
              throw error
            }
          } finally {
            if (isManagedProfileQuarantined(profileKey(instance)))
              void waitManagedProfileSettled(profileKey(instance)).then(release)
            else release()
          }
        }
      )
    }
  }
}

/** 脚本同目录探测真实 node；找不到返回 null（由调用方回退 Electron 兜底）。 */
function defaultResolveNode(scriptPath: string): string | null {
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
  const sameDir = join(dirname(scriptPath), nodeName)
  return existsSync(sameDir) ? sameDir : null
}
