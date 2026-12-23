/**
 * 本机实例运行时管理：启动排队与取消、停止与外部接管、dsh 版本升级、状态发布。
 * 启动来源解析与 spawn 管线在 launch.ts；本模块保留就绪监视续体与进程回收。
 * 不 import Electron，状态只经 `onStatus` 向外发布，因此可脱离 Electron 单独测试。
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type {
  DshVersionProgressEvent,
  EnvironmentDiff,
  InstanceStatusEvent,
  LocalInstance
} from '@shared/contracts'
import type { PortProbe } from './port-allocator'
import type { InstanceStore } from '../registry/instance-store'
import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'
import { rejectPluginLease, type PluginLeaseReason } from './plugin-lease-guard'
import { canonicalProfilePath } from './profile-path'
import { isManagedProfileQuarantined } from './plugin-managed-command'
import { createLogRing } from '../log-ring'
import { resolveLoginPathOnce } from './login-path'
import { resolveShellEnvOnce } from './shell-env'
import { diffEnvironment } from './env-diff'
import { httpHealthProbe, type HealthProbe } from '../transport/probe'
import { createStatusBus } from '../transport/status-bus'
import {
  detachedSpawn,
  killProcessGroup,
  killProcessTreeAndWait,
  waitForProcessExit,
  type SpawnLike,
  type SpawnedProcess
} from '../transport/spawn'
import { waitForProcessGroupDrain } from '../transport/process-tree'
import type { Entry } from './entry'
import type { PluginProfileLease } from './plugin-live-contracts'
import { createLauncher, type LaunchOptions } from './launch'
import { createReadyMonitor } from './local-runtime-ready'
import { createUpgradeOrchestrator } from './local-runtime-upgrade'
import type { SystemDshInstaller } from './system-dsh-install'
import { defaultNodeInvocation, resolveNodeFor } from './node-resolution'
import {
  initialRestartProgress,
  markRestartReady,
  planUnexpectedExit,
  type RestartPolicy,
  type RestartProgress
} from './local-restart-policy'

/** dsh 就绪输出：`dsh web: http://127.0.0.1:52300/?token=...` */
const READY_PATTERN = /dsh\s+web:\s+(https?:\/\/\S+)/i

/** 诊断用的日志环形缓冲行数 */
const LOG_BUFFER_LINES = 80

/** 自动重启等待时长的人读文案；生产值在 1–30 秒之间。 */
function formatRestartDelay(ms: number): string {
  return ms >= 1_000 ? `${Math.round(ms / 1_000)} 秒` : `${Math.round(ms)} 毫秒`
}

export interface LocalRuntimeOptions extends LaunchOptions {
  /** 实例注册表；升级编排完成后回写 dshVersion，自动重启前读取最新配置。 */
  store: Pick<InstanceStore, 'update' | 'get'>
  /** 缺省用 Electron 自带 Node（ELECTRON_RUN_AS_NODE）执行 dsh 入口 */
  nodeInvocation?: { command: string; args: string[]; env: NodeJS.ProcessEnv }
  spawnImpl?: SpawnLike
  probe?: HealthProbe
  /** 端口可绑定探测（注入以便测试端口分配时序；缺省用真实 bind 探测） */
  portProbe?: PortProbe
  profile?: string
  /** 用户主目录来源；仅用来生成固定 ~/.dsh，不接受 renderer 指定路径。 */
  homeDir?: () => string
  readyTimeoutMs?: number
  stopGraceMs?: number
  /**
   * Windows 下确认整棵进程树已停止：只有 taskkill 成功且直接子进程退出才返回 true。
   * 未提供时沿用无法确认子树的回收路径，未确认的进程会继续阻塞插件操作。
   */
  killTreeAndWait?: (child: SpawnedProcess, timeoutMs: number) => Promise<boolean>
  /**
   * 等待整棵进程树排空的上限（POSIX）。
   *
   * dsh 收到 SIGTERM 后走异步优雅退出，最长 5 秒（dsh 的
   * PROCESS_SHUTDOWN_TIMEOUT_MS）；超过这个时间还没排空就升级为强杀整组。
   */
  drainTimeoutMs?: number
  /** stopAll 等待启动队列排空的上限；超时放弃等待，退出不被卡死的安装拖住。 */
  stopAllDrainMs?: number
  healthTimeoutMs?: number
  healthProbeRetries?: number
  healthProbeRetryMs?: number
  now?: () => number
  /**
   * 意外退出自动重启的退避参数（毫秒）。缺省与 SSH 隧道同口径：
   * 1s 起步、翻倍到 30s 封顶、稳定运行 60s 后重置；连续 5 次未能就绪则放弃。
   */
  restartPolicy?: Partial<RestartPolicy>
  /**
   * 为本机（`path` 来源）启动器解析一个真实 node 可执行文件；缺省按「同目录 → PATH」探测。
   * 注入以便测试固定该解析结果（默认实现要读真实文件系统）。
   */
  resolveNode?: (scriptPath: string) => string | null
  /**
   * 登录环境 PATH 解析（登录 shell / Windows 注册表）；null=不可用时回退继承 PATH。
   * 缺省用进程内缓存的真实解析；注入以便测试。可选 `.invalidate()` 供 refreshEnv 清缓存，
   * 可选 `.peek()` 读缓存作刷新前基线（不触发解析）。
   */
  loginPath?: (() => Promise<string | null>) & {
    invalidate?: () => void
    peek?: () => Promise<string | null> | undefined
  }
  /**
   * 当前用户登录 shell 的完整环境解析（含 .zshrc/.bashrc 的 export）；null=不可用。
   * 缺省用进程内缓存的真实解析；注入以便测试。可选 `.invalidate()` / `.peek()`，同上。
   */
  shellEnv?: (() => Promise<Map<string, string> | null>) & {
    invalidate?: () => void
    peek?: () => Promise<Map<string, string> | null> | undefined
  }
  /**
   * 是否把登录 shell 完整环境合并进本机实例；false 时仅合并 PATH（回退旧行为）。
   * 缺省 true；由设置项 inheritShellEnv 决定，读取函数注入以便运行中改设置即时生效。
   */
  inheritShellEnv?: () => boolean
  /**
   * 每次启动、确定目标 dsh 版本后、真正 spawn 前调用（不阻断启动流程的失败由实现方自行收敛）。
   * 用于「dsh 版本变更后首次启动核对插件兼容性」这类与运行时版本绑定的准备工作。
   */
  beforeSpawn?: (instance: LocalInstance, version: string) => Promise<void>
  /** 系统 dsh 的安装方式探测与原位 npm 升级；缺省时系统升级仍拒绝。 */
  systemDsh?: SystemDshInstaller
  /** 系统 dsh 原位升级的二次确认；缺省视为拒绝。 */
  confirmSystemUpgrade?: (request: {
    latest: string
    current: string
    prefix: string
  }) => Promise<boolean>
}

export interface LocalRuntimeManager {
  onStatus(listener: (event: InstanceStatusEvent) => void): () => void
  /** 订阅 dsh 版本升级进度；返回取消订阅函数。 */
  onUpgradeProgress(listener: (event: DshVersionProgressEvent) => void): () => void
  /**
   * 升级到 registry 最新可用版本（按版本比较取最大，含 rc/alpha 等预发布渠道 —— dsh 以
   * 预发布渠道持续发布，dist-tags.latest 常滞后）：解析版本 →（运行中先停）→ 安装 →
   * 回写注册表 →（升级前在运行则重启）。
   * 公共空间且运行系统默认 dsh 的实例例外：仅 npm 全局安装可由系统 npm 原位升级，
   * 升级前需二次确认；其它安装方式拒绝并提示原安装器。
   * 调用立即返回并后台执行，进展经 onUpgradeProgress 回推；
   * 失败以 phase='error' 结束：隔离目录保留旧版，升级前在运行的实例停在停止态。
   */
  upgradeInstance(instance: LocalInstance): Promise<void>
  /** 面向主进程的私有工作区 URL；本地 BrowserAuth token 不得出现在状态事件中。 */
  urlOf(id: string): string | null
  statusOf(id: string): InstanceStatusEvent | null
  runningIds(): string[]
  /**
   * Hub 自己 spawn 的实例所占的端口。
   *
   * 外部 dsh 探测用它排除 Hub 托管的实例:包装器进程先于它的 dsh 子进程退出时,
   * dsh 的父 pid 被 init 收养,不再挂在 Hub 主进程的进程树下,只靠进程树会漏。
   *
   * 只含 hub spawn 的实例:接管进来的外部实例不算 —— 它本来就该继续作为
   * 「外部 dsh」被识别出来(详情页的接管卡片依赖这一点)。
   */
  managedPorts(): number[]
  start(instance: LocalInstance): Promise<void>
  stop(id: string): Promise<void>
  /** 绑定已证明的运行中 profile，或占用空闲 profile；不停止任何实例。 */
  acquirePluginProfile(instance: LocalInstance): Promise<PluginProfileLease>
  /**
   * 排空托管实例并保留插件更新租约；释放前禁止启动、接管与运行时升级。
   * 外部接管、未获停止许可或无法确认进程树退出时拒绝。释放函数可重复调用。
   */
  preparePluginUpdate(
    id: string,
    allowStop: boolean,
    onStopping?: () => void | Promise<void>
  ): Promise<() => void>
  /** 按实际 DSH_HOME/profile 占用一次租约；同 profile 的其它实例不得借本次确认一并停止。 */
  prepareProfileUpdate(
    instance: LocalInstance,
    allowStop: boolean,
    onStopping?: () => void | Promise<void>
  ): Promise<() => void>
  stopAll(): Promise<void>
  /**
   * 失效并重新解析登录环境缓存（PATH / shell 环境），使下一次启动的实例解析到最新环境。
   * 用于用户装了新工具（如 git）后无需重启 app：清缓存并预热，之后 (重)启实例即生效。
   * 已在运行的实例进程环境不可变，须由调用方重启后才会用上新环境。
   * 返回刷新前后的差异（只含 PATH 条目与变量名），供调用方报告「多了什么」。
   */
  refreshEnv(): Promise<EnvironmentDiff>
  /**
   * 接管后 statusOf 返回 running + 外部 URL,「打开视图」直接可用;
   * stop() 只断开接管,**绝不终止**用户自己的进程。
   */
  adopt(instance: LocalInstance, external: AdoptTarget): Promise<void>
}

/** 每个实例的自动重启进度与待执行定时器。 */
interface RestartRuntime {
  timer: NodeJS.Timeout | null
  progress: RestartProgress
}

/** 接管目标(来自 external-dsh 的只读探测;端口必须已确定) */
export interface AdoptTarget {
  pid: number
  port: number
  /** `--patch <file>` 取值(dush 形态);仅用于展示 */
  patch: string | null
  /** 已验证的完整访问 URL；外部 dsh 开启 browser-auth 时包含用户提供的 token。 */
  url?: string
}

export function createLocalRuntime(options: LocalRuntimeOptions): LocalRuntimeManager {
  const spawnImpl = options.spawnImpl ?? detachedSpawn
  const probe = options.probe ?? httpHealthProbe
  const nodeInvocation = options.nodeInvocation ?? defaultNodeInvocation()
  const profile = options.profile ?? 'web'
  const homeDir = options.homeDir ?? homedir
  const resolveNode =
    options.resolveNode ?? ((scriptPath: string) => resolveNodeFor(scriptPath, homeDir()))
  const loginPath = options.loginPath ?? resolveLoginPathOnce
  const shellEnv = options.shellEnv ?? resolveShellEnvOnce
  const inheritShellEnv = options.inheritShellEnv ?? ((): boolean => true)
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000
  const stopGraceMs = options.stopGraceMs ?? 3_000
  const killTreeAndWait = options.killTreeAndWait
  // dsh 的优雅退出上限是 5s（dsh 内部 PROCESS_SHUTDOWN_TIMEOUT_MS）；
  // 多留 1s 余量，超时后升级强杀整组。
  const drainTimeoutMs = options.drainTimeoutMs ?? 6_000
  const stopAllDrainMs = options.stopAllDrainMs ?? 10_000
  const healthTimeoutMs = options.healthTimeoutMs ?? 5_000
  // 就绪探测重试次数默认 5 次，与 HTTP 端点一致；见 probe.ts 的 retryProbe。
  const healthProbeRetries = options.healthProbeRetries ?? 5
  const healthProbeRetryMs = options.healthProbeRetryMs ?? 500
  const portProbe = options.portProbe
  const now = options.now ?? (() => Date.now())
  const restartPolicy: RestartPolicy = {
    baseMs: options.restartPolicy?.baseMs ?? 1_000,
    maxMs: options.restartPolicy?.maxMs ?? 30_000,
    stableMs: options.restartPolicy?.stableMs ?? 60_000,
    maxStartFailures: options.restartPolicy?.maxStartFailures ?? 5
  }

  const entries = new Map<string, Entry>()
  /** 每个实例的自动重启进度；退出、就绪与显式启动时更新。 */
  const restartStates = new Map<string, RestartRuntime>()
  /** stopAll 之后为 true：不再安排任何自动重启（应用正在退出）。 */
  let disposed = false
  const upgradeListeners = new Set<(event: DshVersionProgressEvent) => void>()
  /** 正在升级的实例；升级结束（含失败）即释放。 */
  const upgradingIds = new Set<string>()
  /** 启动阶段串行队列：同一时刻只让一个实例走完「安装 → 分配端口 → spawn → 就绪」 */
  let startChain: Promise<unknown> = Promise.resolve()
  /**
   * Generation-based cancellation: each start() call captures a generation number;
   * stop() records the current generation as the cancellation point.
   * A queued task is cancelled only if cancelGeneration >= its own generation,
   * so a new start after stop correctly proceeds while old queued starts stay cancelled.
   */
  const cancelGeneration = new Map<string, number>()
  const instanceGeneration = new Map<string, number>()
  /** 已进入启动流程的任务计数；退出时必须连同已排队任务一并取消。 */
  const pendingStartCounts = new Map<string, number>()
  /** 插件更新占用期间，任何启动入口都不能创建新进程。 */
  const pluginUpdateLeases = new Set<string>()
  const profileUpdateLeases = new Map<string, symbol>()
  const pendingProfilePaths = new Map<string, Set<string>>()
  const runtimeProfilePaths = new Map<string, string>()
  const upgradingProfilePaths = new Map<string, string>()
  const childProfilePaths = new WeakMap<SpawnedProcess, string>()
  /** 记录实际启动器；wrapper 还需 DSH_BIN 注入证据，不能借配置变更退化成默认启动。 */
  const childLaunchContexts = new WeakMap<
    SpawnedProcess,
    { launcher: string | null; version: string; entryBound: boolean }
  >()
  const pluginUpdateCancelGeneration = new Map<string, number>()
  const pendingStartDrainers = new Map<string, Set<() => void>>()
  /** 已创建的进程树在确认排空前保留，即使启动器已退出并丢失运行条目。 */
  const unconfirmedChildren = new Map<string, Set<SpawnedProcess>>()
  const observedChildExits = new WeakSet<SpawnedProcess>()
  const confirmedTreeStops = new WeakSet<SpawnedProcess>()
  let activeSpawn: {
    id: string
    gen: number
    launcher: string | null
    dshBin: string | null
    version: string
  } | null = null

  function profilePath(instance: LocalInstance): string {
    const home = instance.useDefaultSpace
      ? join(homeDir(), '.dsh')
      : join(options.dataRoot, 'homes', instance.id)
    return canonicalProfilePath(join(home, 'profiles', instance.profile ?? profile))
  }

  function assertProfileIdle(instance: LocalInstance): void {
    assertPluginUpdateIdle(instance.id)
    const identity = profilePath(instance)
    if (profileUpdateLeases.has(identity) || isManagedProfileQuarantined(identity)) {
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.runtime.leaseBusy'))
    }
  }

  async function currentInstance(instance: LocalInstance): Promise<LocalInstance> {
    const record = await options.store.get(instance.id)
    if (record === null) return instance
    if (record.transport !== 'local' || record.id !== instance.id) {
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.runtime.leaseBusy'))
    }
    return record
  }

  async function assertProfileUpdateContext(
    instance: LocalInstance,
    identity: string
  ): Promise<void> {
    const current = await currentInstance(instance)
    // 旧适配器不持有运行态租约，只支持直接启动的实例。
    assertProvenLauncher(current, null)
    assertProfileContext(instance, current, identity)
  }

  function assertProvenLauncher(current: LocalInstance, provenLauncher: string | null): void {
    // null 表示直接启动；缺失的启动证据由调用方单独处理。
    const expectedLauncher = provenLauncher ?? 'dsh'
    if ((current.launcher ?? 'dsh') !== expectedLauncher) {
      throw rejectPluginLease({
        reason: 'entry',
        check: 'launcher-evidence-changed',
        instanceId: current.id,
        evidence: { record: current.launcher ?? 'dsh', proven: expectedLauncher }
      })
    }
  }

  function assertProfileContext(
    instance: LocalInstance,
    current: LocalInstance,
    identity: string
  ): void {
    if (profilePath(current) !== identity) {
      throw rejectPluginLease({
        reason: 'record',
        check: 'profile-path-changed',
        instanceId: instance.id,
        evidence: { expected: identity, actual: profilePath(current) }
      })
    }
    if (current.dshVersion !== instance.dshVersion) {
      throw rejectPluginLease({
        reason: 'record',
        check: 'record-version-changed',
        instanceId: instance.id,
        evidence: { expected: instance.dshVersion, actual: current.dshVersion }
      })
    }
    if (current.launcher !== instance.launcher) {
      throw rejectPluginLease({
        reason: 'record',
        check: 'record-launcher-changed',
        instanceId: instance.id,
        evidence: { expected: instance.launcher, actual: current.launcher }
      })
    }
  }

  function pluginProfileCandidates(id: string): Set<string> {
    return new Set([
      id,
      ...entries.keys(),
      ...pendingStartCounts.keys(),
      ...unconfirmedChildren.keys(),
      ...upgradingIds,
      ...upgradingProfilePaths.keys(),
      ...[...restartStates].filter(([, state]) => state.timer !== null).map(([key]) => key)
    ])
  }

  async function assertPluginProfileOccupancy(
    instance: LocalInstance,
    identity: string,
    allowedEntry: Entry | undefined
  ): Promise<void> {
    const records = new Map(
      await Promise.all(
        [...pluginProfileCandidates(instance.id)].map(
          async (id) => [id, await options.store.get(id)] as const
        )
      )
    )
    const current = records.get(instance.id)
    if (current == null) {
      throw rejectPluginLease({
        reason: 'record',
        check: 'instance-record-missing',
        instanceId: instance.id
      })
    }
    if (current.transport !== 'local' || current.id !== instance.id) {
      throw rejectPluginLease({
        reason: 'record',
        check: 'instance-record-changed',
        instanceId: instance.id,
        evidence: { transport: current.transport }
      })
    }
    // wrapper 的入口证据只在 spawn 时采集一次：条目还在但证据丢了，就无法证明跑的是哪份 dsh。
    const context = allowedEntry?.child ? childLaunchContexts.get(allowedEntry.child) : undefined
    if (allowedEntry !== undefined) {
      if (context === undefined) {
        throw rejectPluginLease({
          reason: 'entry',
          check: 'launch-evidence-missing',
          instanceId: instance.id
        })
      }
      if (context.version !== allowedEntry.version) {
        throw rejectPluginLease({
          reason: 'entry',
          check: 'launch-version-drift',
          instanceId: instance.id,
          evidence: { expected: allowedEntry.version, actual: context.version }
        })
      }
      if (context.launcher !== null && !context.entryBound) {
        throw rejectPluginLease({
          reason: 'entry',
          check: 'wrapper-entry-unbound',
          instanceId: instance.id,
          evidence: { launcher: context.launcher }
        })
      }
      assertProvenLauncher(current, context.launcher)
    }
    assertProfileContext(instance, current, identity)
    for (const id of pluginProfileCandidates(instance.id)) {
      const record = records.get(id)
      const paths = [
        runtimeProfilePaths.get(id),
        upgradingProfilePaths.get(id),
        ...(pendingProfilePaths.get(id) ?? []),
        ...[...(unconfirmedChildren.get(id) ?? [])].map((child) => childProfilePaths.get(child))
      ].filter((path) => path !== undefined)
      const unknownChild = [...(unconfirmedChildren.get(id) ?? [])].some(
        (child) => childProfilePaths.get(child) === undefined
      )
      const matches =
        id === instance.id ||
        (record?.transport === 'local' && profilePath(record) === identity) ||
        paths.some((path) => canonicalProfilePath(path) === identity)
      if (!matches) continue
      // 同一 profile 上的判定可能落在别的实例（成员）上：日志里带上成员标识才定位得到。
      const evidence = { member: id === instance.id ? null : id }
      if (!records.has(id)) {
        throw rejectPluginLease({
          reason: 'record',
          check: 'instance-record-missing',
          instanceId: instance.id,
          evidence
        })
      }
      if (unknownChild) {
        throw rejectPluginLease({
          reason: 'child',
          check: 'child-tree-unknown',
          instanceId: instance.id,
          evidence
        })
      }
      if (disposed) {
        throw rejectPluginLease({
          reason: 'lease',
          check: 'runtime-disposed',
          instanceId: instance.id,
          evidence
        })
      }
      if (upgradingIds.has(id) || upgradingProfilePaths.has(id)) {
        throw rejectPluginLease({
          reason: 'busy',
          check: 'runtime-upgrading',
          instanceId: instance.id,
          evidence
        })
      }
      if (pendingStartCounts.has(id)) {
        throw rejectPluginLease({
          reason: 'busy',
          check: 'start-pending',
          instanceId: instance.id,
          evidence
        })
      }
      if (restartStates.get(id)?.timer != null) {
        throw rejectPluginLease({
          reason: 'busy',
          check: 'restart-pending',
          instanceId: instance.id,
          evidence
        })
      }
      if (id !== instance.id && entries.has(id)) {
        throw rejectPluginLease({
          reason: 'busy',
          check: 'other-instance-running',
          instanceId: instance.id,
          evidence: { member: id }
        })
      }
      if (
        [...(unconfirmedChildren.get(id) ?? [])].some(
          (child) => id !== instance.id || child !== allowedEntry?.child
        )
      ) {
        throw rejectPluginLease({
          reason: 'child',
          check: 'child-tree-unknown',
          instanceId: instance.id,
          evidence
        })
      }
    }
  }

  async function assertCurrentProfileIdle(instance: LocalInstance): Promise<void> {
    assertProfileIdle(instance)
    const current = await currentInstance(instance)
    assertProfileIdle(instance)
    assertProfileIdle(current)
    const runningPath = runtimeProfilePaths.get(instance.id)
    if (
      entries.has(instance.id) &&
      runningPath !== undefined &&
      profileUpdateLeases.has(runningPath)
    ) {
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.runtime.leaseBusy'))
    }
  }

  function assertPluginUpdateIdle(id: string): void {
    if (pluginUpdateLeases.has(id)) {
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.runtime.leaseBusy'))
    }
  }

  function decrementPendingStart(id: string): void {
    const next = (pendingStartCounts.get(id) ?? 1) - 1
    if (next <= 0) {
      pendingStartCounts.delete(id)
      pendingProfilePaths.delete(id)
      for (const done of pendingStartDrainers.get(id) ?? []) done()
      pendingStartDrainers.delete(id)
    } else pendingStartCounts.set(id, next)
  }

  async function waitForPendingStarts(id: string): Promise<void> {
    if (!pendingStartCounts.has(id)) return
    await new Promise<void>((resolve, reject) => {
      const listeners = pendingStartDrainers.get(id) ?? new Set<() => void>()
      const done = (): void => {
        clearTimeout(timer)
        listeners.delete(done)
        if (listeners.size === 0) pendingStartDrainers.delete(id)
        resolve()
      }
      const timer = setTimeout(() => {
        listeners.delete(done)
        if (listeners.size === 0) pendingStartDrainers.delete(id)
        reject(
          new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.runtime.startsPending')
          )
        )
      }, stopAllDrainMs)
      listeners.add(done)
      pendingStartDrainers.set(id, listeners)
    })
  }

  function enqueueStart<T>(task: () => Promise<T>): Promise<T> {
    const next = startChain.then(task, task)
    startChain = next.catch(() => undefined)
    return next
  }

  /** 日志环形缓冲：切行规则与 SSH 隧道共用（见 main/log-ring）。 */
  const logRing = createLogRing({ maxLines: LOG_BUFFER_LINES })
  const bus = createStatusBus(now, 'local-runtime')
  const { emit: emitBus, onStatus, statusOf } = bus

  function restartRuntimeOf(id: string): RestartRuntime {
    let runtime = restartStates.get(id)
    if (runtime === undefined) {
      runtime = { timer: null, progress: initialRestartProgress(restartPolicy) }
      restartStates.set(id, runtime)
    }
    return runtime
  }

  /** 取消待执行的自动重启并清空退避与计数；没有状态时为空操作。 */
  function resetRestartProgress(id: string): void {
    const runtime = restartStates.get(id)
    if (runtime === undefined) return
    if (runtime.timer !== null) {
      clearTimeout(runtime.timer)
      runtime.timer = null
    }
    runtime.progress = initialRestartProgress(restartPolicy)
  }

  /**
   * 状态发布 + 自动重启进度维护：running 记录稳定计时起点并清零启动失败计数。
   *
   * `readyAt` 只在 running 时刷新、由退出决策读取，因此这里不能在 error/starting
   * 时清掉它 —— 否则「跑满 60 秒后崩溃」会被误判成未稳定。
   */
  function emit(
    id: string,
    status: InstanceStatusEvent['status'],
    extra: Partial<InstanceStatusEvent> = {}
  ): void {
    const previous = statusOf(id)?.status
    emitBus(id, status, extra)
    // 只在「进入 running」时记录稳定起点；重复 start 重播 running 不刷新它，
    // 否则运行十分钟的实例会被当成刚就绪，崩溃后退避无法重置。
    if (status === 'running' && previous !== 'running') {
      const runtime = restartRuntimeOf(id)
      runtime.progress = markRestartReady(runtime.progress, now())
    }
  }

  /**
   * 非停止原因的子进程退出：发布失败状态，并在实例开启自动重启时安排下一次拉起。
   *
   * 配置在退出时重新读注册表：运行中关掉开关后，本次崩溃就不该再重启。
   * 读取注册表是异步的，期间的退出/删除在完成后会再次检查。
   */
  function handleUnexpectedExit(
    id: string,
    exit: {
      code: number | null
      signal: NodeJS.Signals | null
      wasReady: boolean
      logTail: string | null
    }
  ): void {
    if (disposed || pluginUpdateLeases.has(id)) return
    const baseDetail = `进程意外退出（code=${exit.code ?? 'null'} signal=${exit.signal ?? 'null'}）${
      exit.logTail !== null ? `；日志 ${exit.logTail}` : ''
    }`
    const runtime = restartRuntimeOf(id)
    const generation = instanceGeneration.get(id) ?? 0
    void (async () => {
      let restartable = false
      try {
        const record = await options.store.get(id)
        restartable = record?.transport === 'local' && record.autoRestart
      } catch (error) {
        // 读注册表失败按「不可重启」处理：宁可停在失败态，也不拿陈旧配置盲目拉起。
        console.error('[local-runtime] 读取实例记录失败，跳过自动重启：', error)
      }
      if (disposed || pluginUpdateLeases.has(id)) return
      // 读取期间用户已停止（取消点登记）或已发起新的启动：旧退出的状态与重启都作废，
      // 否则迟到的 error 会覆盖 stopped/starting，甚至把用户刚停掉的实例重新拉起。
      if ((cancelGeneration.get(id) ?? -1) >= generation) return
      if ((instanceGeneration.get(id) ?? 0) !== generation) return
      if (!restartable) {
        runtime.progress = initialRestartProgress(restartPolicy)
        emit(id, 'error', { detail: baseDetail })
        return
      }
      const plan = planUnexpectedExit(runtime.progress, exit.wasReady, restartPolicy, now())
      runtime.progress = plan.progress
      if (plan.kind === 'give-up') {
        emit(id, 'error', {
          detail: `${baseDetail}；已连续 ${plan.failures} 次未能就绪，停止自动重启，请手动启动排查`
        })
        return
      }
      runtime.timer = setTimeout(() => {
        runtime.timer = null
        void autoRestart(id).catch((error: unknown) =>
          console.error('[local-runtime] 自动重启失败：', error)
        )
      }, plan.delayMs)
      runtime.timer.unref?.()
      emit(id, 'error', {
        detail: `${baseDetail}；${formatRestartDelay(plan.delayMs)}后自动重启`
      })
    })().catch((error: unknown) => {
      console.error('[local-runtime] 自动重启决策失败：', error)
      emit(id, 'error', { detail: baseDetail })
    })
  }

  /** 定时器到点后按注册表最新配置拉起；期间被停止（取消点登记）则放弃。 */
  async function autoRestart(id: string): Promise<void> {
    if (disposed || pluginUpdateLeases.has(id)) return
    if ((cancelGeneration.get(id) ?? -1) >= (instanceGeneration.get(id) ?? 0)) return
    let record: LocalInstance | null = null
    try {
      const current = await options.store.get(id)
      record = current?.transport === 'local' && current.autoRestart ? current : null
    } catch (error) {
      console.error('[local-runtime] 自动重启前读取实例记录失败：', error)
    }
    if (disposed || pluginUpdateLeases.has(id)) return
    if (record === null) {
      emit(id, 'stopped', { detail: '自动重启已取消（实例已删除或已关闭自动重启）' })
      return
    }
    if ((cancelGeneration.get(id) ?? -1) >= (instanceGeneration.get(id) ?? 0)) return
    await startInstance(record)
  }

  /** 就绪续体（校验 URL → 健康探测 → 发布 running，见 local-runtime-ready）。 */
  const handleReady = createReadyMonitor({
    entries,
    emit,
    probe,
    healthProbeRetries,
    healthProbeRetryMs,
    healthTimeoutMs,
    killTree
  })

  function emitUpgrade(event: DshVersionProgressEvent): void {
    for (const listener of upgradeListeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[local-runtime] 升级进度监听器抛错：', error)
      }
    }
  }

  function killTree(entry: Entry, signal: NodeJS.Signals): void {
    // 外部接管的条目没有子进程(hub 没 spawn 过):绝不对它做任何 kill
    if (entry.child) killProcessGroup(entry.child, signal)
  }

  async function waitForExit(entry: Entry, timeoutMs: number): Promise<boolean> {
    // 外部接管条目没有子进程:没什么可等的,视作「已退出」
    if (!entry.child) return true
    return waitForProcessExit(entry.child, timeoutMs)
  }

  /**
   * 等整棵进程树排空：包装器与它 spawn 的 dsh 都不在了才算停干净。
   *
   * 只等「直接子进程退出」是不够的：包装器（dush/duush）收到 SIGTERM 立刻死，
   * 它 spawn 的 dsh 被 reparent 到 init 并继续走一段异步优雅退出
   * （dsh 的 PROCESS_SHUTDOWN_TIMEOUT_MS = 5s），期间仍占着工作区端口。
   * 这段窗口里宣布停止完成，重启就会撞端口，旧 dsh 还会被外部探测
   * 当成「用户自己起的 dsh」（见 docs/adr/0012）。
   *
   * Windows 上没有进程组概念（taskkill /T 同步杀整棵树，退出即排空），
   * 因此只在 POSIX 走排空等待。
   */
  async function waitForTreeDrain(entry: Entry, timeoutMs = drainTimeoutMs): Promise<boolean> {
    const child = entry.child
    if (!child || process.platform === 'win32') return true
    const pgid = child.pid
    if (pgid === undefined) return true
    return waitForProcessGroupDrain(pgid, { timeoutMs })
  }

  function watchStdout(id: string, entry: Entry): void {
    const onChunk = (target: 'stdout' | 'stderr') => (chunk: unknown) => {
      const lines = logRing.push(entry, chunk)
      if (target === 'stderr') return
      for (const line of lines) {
        const match = READY_PATTERN.exec(line)
        if (match?.[1] && !entry.ready && !entry.stopping) {
          void handleReady(id, entry, match[1])
          return
        }
      }
    }
    const child = entry.child
    // 只有 hub spawn 出来的条目才有 stdout/stderr 可监听(外部接管条目没有)
    if (!child) return
    child.stdout?.on('data', onChunk('stdout'))
    child.stderr?.on('data', onChunk('stderr'))
  }

  // 启动来源解析与 spawn 管线在 launch.ts；此处注入状态发布、共享状态、解析后的启动配置
  // 与管理器侧的就绪监视续体（watchStdout）和进程回收（killTree）。
  const beforeSpawn = options.beforeSpawn
  const { resolveLaunch, spawnAndWatch } = createLauncher({
    emit,
    entries,
    cancelGeneration,
    options: {
      installer: options.installer,
      pathProbe: options.pathProbe,
      confirmDownload: options.confirmDownload,
      dataRoot: options.dataRoot,
      pnpmBinDir: options.pnpmBinDir,
      nodeFallbackBinDir: options.nodeFallbackBinDir
    },
    portProbe,
    homeDir,
    profile,
    resolveNode,
    nodeInvocation,
    beforeActualSpawn: assertCurrentProfileIdle,
    spawnImpl: (invocation) => {
      // 环境解析与端口分配会 await；最后一刻再核对取消代，不能迟到 spawn。
      if (activeSpawn !== null) {
        assertPluginUpdateIdle(activeSpawn.id)
        if ((pluginUpdateCancelGeneration.get(activeSpawn.id) ?? -1) >= activeSpawn.gen) {
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.runtime.startCancelled')
          )
        }
      }
      const selectedIndex = invocation.args.lastIndexOf('--profile')
      const selectedProfile = selectedIndex < 0 ? undefined : invocation.args[selectedIndex + 1]
      if (selectedProfile === undefined) {
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.runtime.unknown'))
      }
      const actualProfile = canonicalProfilePath(join(invocation.cwd, 'profiles', selectedProfile))
      if (profileUpdateLeases.has(actualProfile) || isManagedProfileQuarantined(actualProfile)) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.runtime.leaseBusy')
        )
      }
      const child = spawnImpl(invocation)
      if (activeSpawn !== null) {
        const children = unconfirmedChildren.get(activeSpawn.id) ?? new Set<SpawnedProcess>()
        children.add(child)
        unconfirmedChildren.set(activeSpawn.id, children)
        runtimeProfilePaths.set(activeSpawn.id, actualProfile)
        childProfilePaths.set(child, actualProfile)
        childLaunchContexts.set(child, {
          launcher: activeSpawn.launcher,
          version: activeSpawn.version,
          entryBound:
            activeSpawn.dshBin !== null &&
            isAbsolute(activeSpawn.dshBin) &&
            invocation.env.DSH_BIN === activeSpawn.dshBin &&
            invocation.env.DSH_HOME === invocation.cwd
        })
        child.on('exit', () => observedChildExits.add(child))
      }
      return child
    },
    inheritShellEnv,
    shellEnv,
    loginPath,
    readyTimeoutMs,
    watchStdout,
    killTree,
    onUnexpectedExit: handleUnexpectedExit
  })

  /** 一次实际启动（含排队、安装、端口分配与 spawn）；自动重启也走这条路径。 */
  async function startInstance(instance: LocalInstance): Promise<void> {
    const id = instance.id
    assertProfileIdle(instance)
    const existing = entries.get(id)
    if (existing && !existing.stopping) {
      await assertCurrentProfileIdle(instance)
      // 重复 start 只重播一次当前状态,不重复 spawn
      emit(id, existing.ready ? 'running' : 'starting', {
        version: existing.version,
        runtimeSource: existing.runtimeSource,
        ...(existing.port !== null ? { port: existing.port } : {}),
        ...(existing.command !== undefined ? { command: existing.command } : {}),
        detail: '实例已在运行，忽略重复启动'
      })
      return
    }

    // 新的启动请求：递增 generation（不删除旧 cancel，旧 queued task 检查自己的 generation）
    const gen = (instanceGeneration.get(id) ?? 0) + 1
    instanceGeneration.set(id, gen)
    pendingStartCounts.set(id, (pendingStartCounts.get(id) ?? 0) + 1)
    const pendingProfiles = pendingProfilePaths.get(id) ?? new Set<string>()
    pendingProfiles.add(profilePath(instance))
    pendingProfilePaths.set(id, pendingProfiles)
    let launchStarted = false
    try {
      await assertCurrentProfileIdle(instance)
      launchStarted = true
      if ((cancelGeneration.get(id) ?? -1) >= gen) {
        emit(id, 'stopped', { detail: '已取消启动' })
        return
      }
      const launch = await resolveLaunch(id, gen, instance)
      if (launch === null) return
      if ((cancelGeneration.get(id) ?? -1) >= gen) return
      await assertCurrentProfileIdle(instance)
      // 目标版本已定、尚未 spawn：与运行时版本绑定的准备（如插件兼容性核对）在此进行；
      // 失败只记日志，绝不阻断启动——插件问题不该让实例起不来。
      if (beforeSpawn !== undefined) {
        try {
          await beforeSpawn(instance, launch.version)
        } catch (error) {
          console.error('[runtime] 启动前准备失败（已忽略，不影响启动）：', error)
        }
      }
      // 启动阶段串行(含安装):避免多实例并发首启时互相干扰(同版本重复安装/并发冷启动)。
      // 关键:串行段要等到「就绪或退出」才结束 —— 端口探测与 dsh 实际绑定之间存在竞态窗口,
      // 若只等 spawn 就放行,两个实例会抢同一端口,后启动的那个会崩溃。
      const outcome = await enqueueStart(async () => {
        activeSpawn = {
          id,
          gen,
          launcher: launch.customLauncherName,
          dshBin: launch.dshBin,
          version: launch.version
        }
        try {
          return await spawnAndWatch(id, gen, instance, launch)
        } finally {
          activeSpawn = null
        }
      })
      if (outcome === 'cancelled') {
        emit(id, 'stopped', { detail: '已取消启动' })
        return
      }
    } catch (error) {
      if (!launchStarted) throw error
      if ((cancelGeneration.get(id) ?? -1) >= gen) {
        emit(id, 'stopped', { detail: '已取消启动' })
      } else {
        emit(id, 'error', {
          detail: error instanceof Error ? error.message : String(error)
        })
      }
    } finally {
      decrementPendingStart(id)
    }
  }

  /** Hub 自有 dsh 的版本升级编排；系统来源由原安装器维护。 */
  const upgradeInstance = createUpgradeOrchestrator({
    installer: options.installer,
    ...(options.pathProbe ? { pathProbe: options.pathProbe } : {}),
    ...(options.systemDsh ? { systemDsh: options.systemDsh } : {}),
    ...(options.confirmSystemUpgrade ? { confirmSystemUpgrade: options.confirmSystemUpgrade } : {}),
    store: options.store,
    emitUpgrade,
    upgradingIds,
    now,
    // 升级要用到停/启/查状态，三者都在下方 manager 上；只在被调用时求值，无环。
    lifecycle: () => manager
  })

  async function prepareInstancePluginUpdate(
    id: string,
    allowStop: boolean,
    onStopping?: () => void | Promise<void>
  ): Promise<() => void> {
    assertPluginUpdateIdle(id)
    if (disposed || upgradingIds.has(id)) {
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.runtime.exitingOrUpgrading')
      )
    }
    if (
      entries.get(id)?.runtimeSource === 'external' ||
      statusOf(id)?.runtimeSource === 'external'
    ) {
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.runtime.externalOwned')
      )
    }
    const active =
      entries.has(id) || pendingStartCounts.has(id) || restartStates.get(id)?.timer != null
    if (active && !allowStop) {
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.runtime.stopConfirmation')
      )
    }
    pluginUpdateLeases.add(id)
    pluginUpdateCancelGeneration.set(id, instanceGeneration.get(id) ?? 0)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      pluginUpdateLeases.delete(id)
    }
    try {
      if (active) await onStopping?.()
      if (process.platform === 'win32') {
        for (const child of unconfirmedChildren.get(id) ?? []) {
          // 已退出的父 PID 无法由 taskkill 追溯子树；不能把 PID 不存在当作停止成功。
          if (
            observedChildExits.has(child) ||
            !(await killProcessTreeAndWait(child, stopGraceMs + drainTimeoutMs))
          ) {
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.runtime.treeUnknownReopen')
            )
          }
          confirmedTreeStops.add(child)
        }
      }
      await manager.stop(id)
      await waitForPendingStarts(id)
      // 普通 stop 的有界返回不是租约证明；包括先前未确认退出的进程树。
      for (const child of unconfirmedChildren.get(id) ?? []) {
        const exited = observedChildExits.has(child) || (await waitForProcessExit(child, 1_000))
        const drained =
          process.platform === 'win32'
            ? confirmedTreeStops.has(child)
            : child.pid !== undefined &&
              (await waitForProcessGroupDrain(child.pid, { timeoutMs: 1_000 }))
        if (!exited || !drained) {
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.runtime.treeUnknown')
          )
        }
        unconfirmedChildren.get(id)?.delete(child)
      }
      if (unconfirmedChildren.get(id)?.size === 0) unconfirmedChildren.delete(id)
      if (entries.has(id)) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.runtime.notStopped')
        )
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  const manager: LocalRuntimeManager = {
    onStatus,
    onUpgradeProgress(listener) {
      upgradeListeners.add(listener)
      return () => upgradeListeners.delete(listener)
    },

    async upgradeInstance(instance) {
      await assertCurrentProfileIdle(instance)
      upgradingProfilePaths.set(instance.id, profilePath(instance))
      try {
        await upgradeInstance(instance)
      } finally {
        upgradingProfilePaths.delete(instance.id)
      }
    },

    async preparePluginUpdate(id, allowStop, onStopping) {
      const record = await options.store.get(id)
      if (record === null || record.transport !== 'local' || record.id !== id) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.runtime.leaseBusy')
        )
      }
      return manager.prepareProfileUpdate(record, allowStop, onStopping)
    },

    async acquirePluginProfile(instance) {
      const snapshot = { ...instance }
      const identity = profilePath(snapshot)
      assertProfileIdle(snapshot)
      const token = Symbol()
      profileUpdateLeases.set(identity, token)
      const entry = entries.get(snapshot.id)
      const child = entry?.child
      const accessUrl = entry?.url
      const port = entry?.port
      const version = entry?.version
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        if (profileUpdateLeases.get(identity) === token) profileUpdateLeases.delete(identity)
      }
      const assertCurrent = async (): Promise<void> => {
        await assertPluginProfileOccupancy(snapshot, identity, entry)
        // 逐项判定：同一句「无法确认运行状态」下面可能是完全不同的证据缺失，
        // 每项带稳定的 check 标记进日志，用户文案只保留一类结论。
        const runtimeStatus = statusOf(snapshot.id)
        const reject = (
          reason: PluginLeaseReason,
          check: string,
          evidence: Record<string, string | number | boolean | null | undefined> = {}
        ): InstanceStoreError =>
          rejectPluginLease({ reason, check, instanceId: snapshot.id, evidence })
        if (released) throw reject('lease', 'lease-released')
        if (disposed) throw reject('lease', 'runtime-disposed')
        if (profileUpdateLeases.get(identity) !== token) throw reject('lease', 'lease-superseded')
        if (entries.get(snapshot.id) !== entry) throw reject('lease', 'entry-replaced')
        if (canonicalProfilePath(identity) !== identity)
          throw reject('record', 'profile-not-canonical', { identity })
        if (runtimeStatus?.runtimeSource === 'external') throw reject('external', 'status-external')
        if (entry === undefined) {
          // 没有 Hub 的运行条目却已经是启动中/运行中：要么被外部接管，要么条目记账丢了。
          if (['starting', 'installing', 'running'].includes(runtimeStatus?.status ?? '')) {
            throw reject('external', 'entry-missing', { status: runtimeStatus?.status ?? null })
          }
          return
        }
        if (!entry.ready) throw reject('notReady', 'entry-not-ready')
        if (entry.stopping) throw reject('notReady', 'entry-stopping')
        if (entry.runtimeSource === 'external') throw reject('external', 'entry-external')
        if (child == null) throw reject('child', 'child-missing')
        if (!Number.isInteger(child.pid) || (child.pid ?? 0) <= 0)
          throw reject('child', 'child-pid-invalid', { pid: child.pid ?? null })
        if (observedChildExits.has(child)) throw reject('child', 'child-exited', { pid: child.pid })
        if (entry.child !== child) throw reject('child', 'child-replaced')
        if (runtimeProfilePaths.get(snapshot.id) !== identity)
          throw reject('record', 'runtime-profile-path', {
            expected: identity,
            actual: runtimeProfilePaths.get(snapshot.id) ?? null
          })
        if (childProfilePaths.get(child) !== identity)
          throw reject('record', 'child-profile-path', {
            expected: identity,
            actual: childProfilePaths.get(child) ?? null
          })
        if (!accessUrl) throw reject('entry', 'url-missing')
        if (!port) throw reject('entry', 'port-missing')
        if (!version) throw reject('entry', 'version-missing')
        if (version === 'custom') throw reject('entry', 'version-custom', { entry: entry.version })
        // 租约按取得时的就绪快照绑定：条目被改写（换端口/换 URL/换版本）即视为另一次运行。
        if (entry.url !== accessUrl)
          throw reject('entry', 'url-changed', { expected: accessUrl, actual: entry.url ?? null })
        if (entry.port !== port)
          throw reject('entry', 'port-changed', { expected: port, actual: entry.port ?? null })
        if (entry.version !== version)
          throw reject('entry', 'version-changed', { expected: version, actual: entry.version })
        if (runtimeStatus?.status !== 'running')
          throw reject('notRunning', 'status-not-running', {
            status: runtimeStatus?.status ?? null
          })
      }
      try {
        await assertCurrent()
        return entry === undefined
          ? { mode: 'offline', profileDir: identity, assertCurrent, release }
          : {
              mode: 'live',
              profileDir: identity,
              accessUrl: accessUrl!,
              port: port!,
              version: version!,
              assertCurrent,
              release
            }
      } catch (error) {
        release()
        throw error
      }
    },

    async prepareProfileUpdate(instance, allowStop, onStopping) {
      const identity = profilePath(instance)
      if (profileUpdateLeases.has(identity) || isManagedProfileQuarantined(identity)) {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.runtime.leaseBusy')
        )
      }
      const token = Symbol()
      profileUpdateLeases.set(identity, token)
      const releases: Array<() => void> = []
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        for (const releaseInstance of releases.reverse()) releaseInstance()
        if (profileUpdateLeases.get(identity) === token) profileUpdateLeases.delete(identity)
      }
      try {
        await assertProfileUpdateContext(instance, identity)
        const candidates = new Set([
          instance.id,
          ...entries.keys(),
          ...pendingStartCounts.keys(),
          ...unconfirmedChildren.keys(),
          ...upgradingIds,
          ...[...restartStates].filter(([, state]) => state.timer !== null).map(([id]) => id)
        ])
        const members = new Set([instance.id])
        for (const id of candidates) {
          if (id === instance.id) continue
          const record = await options.store.get(id)
          const matches = record?.transport === 'local' && profilePath(record) === identity
          const actual =
            runtimeProfilePaths.get(id) === identity ||
            pendingProfilePaths.get(id)?.has(identity) === true ||
            upgradingProfilePaths.get(id) === identity ||
            [...(unconfirmedChildren.get(id) ?? [])].some(
              (child) => childProfilePaths.get(child) === identity
            )
          if (matches || actual) {
            if (
              record?.transport === 'local' &&
              record.launcher !== null &&
              record.launcher !== 'dsh'
            ) {
              throw new InstanceStoreError(
                'invalid-state',
                pluginMessage('main.plugin.runtime.unknown')
              )
            }
            members.add(id)
          }
        }
        for (const id of [...members].filter((id) => id !== instance.id).sort()) {
          releases.push(await prepareInstancePluginUpdate(id, false))
        }
        releases.push(await prepareInstancePluginUpdate(instance.id, allowStop, onStopping))
        await assertProfileUpdateContext(instance, identity)
        return release
      } catch (error) {
        release()
        throw error
      }
    },

    statusOf,

    urlOf(id) {
      return entries.get(id)?.url ?? null
    },

    runningIds() {
      return [...entries.keys()]
    },

    managedPorts() {
      // 只收 hub 自己 spawn 的实例所占的端口(child 非 null)。
      // 接管进来的外部实例 child 为 null:它本来就是「外部 dsh」,被接管之后
      // 仍要能被再次识别(详情页的接管卡片靠它出现),不能被排除掉。
      const ports: number[] = []
      for (const entry of entries.values()) {
        if (entry.child === null) continue
        if (entry.port !== null && entry.port > 0) ports.push(entry.port)
      }
      return ports
    },

    async refreshEnv() {
      // 单侧解析失败按不可用（null）处理：diffEnvironment 据此标记该侧不可比。
      const settle = <T>(task: Promise<T>): Promise<T | null> => task.catch(() => null)
      // 基线：优先读缓存里上一次的解析结果（peek 不触发解析）；冷缓存先解析一次建立基线。
      const [beforePath, beforeEnv] = await Promise.all([
        settle(loginPath.peek?.() ?? loginPath()),
        settle(shellEnv.peek?.() ?? shellEnv())
      ])
      // 清掉进程内缓存的登录环境解析；下次启动的实例会重新解析到最新 PATH / shell 环境。
      loginPath.invalidate?.()
      shellEnv.invalidate?.()
      // 预热：重解析的结果既是与基线对比的新值，也让随后（手动或被重启触发）的启动不必等解析。
      const [afterPath, afterEnv] = await Promise.all([settle(loginPath()), settle(shellEnv())])
      return diffEnvironment(
        { path: beforePath, env: beforeEnv },
        { path: afterPath, env: afterEnv }
      )
    },

    async start(instance) {
      // 显式启动是用户意图：清掉待执行的自动重启，退避与失败计数从零开始。
      resetRestartProgress(instance.id)
      await startInstance(instance)
    },

    async stop(id) {
      // 待执行的自动重启没有条目可停，必须在这里取消，否则 stop 之后仍会被拉起。
      const pendingRestart = (restartStates.get(id)?.timer ?? null) !== null
      resetRestartProgress(id)
      const entry = entries.get(id)
      // 无论有无条目都登记取消意图:排队中尚未 spawn 的重复 start 也会被一并取消,
      // 否则「start→start→stop」序列下,后一个排队任务会在停止后把实例重新拉起
      // Generation-based:记录当前 generation 作为取消点
      cancelGeneration.set(id, instanceGeneration.get(id) ?? 0)
      if (!entry) {
        emit(id, 'stopped', {
          detail: pendingRestart ? '已取消待执行的自动重启' : '实例未在运行'
        })
        return
      }
      // 外部接管(hub 没 spawn 过):只断开接管 —— 用户自己的 dsh web 进程必须留着,
      // 我们无权替用户结束它(误杀会连带终止他手工挂着的 patch 实例)。
      if (entry.runtimeSource === 'external') {
        entries.delete(id)
        emit(id, 'stopped', {
          detail: `已断开接管（外部 dsh web 进程 pid ${entry.externalPid ?? '?'} 未终止）`
        })
        return
      }
      entry.stopping = true
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      const child = entry.child
      // Windows 的 taskkill 是整树强杀：只有 taskkill 成功且直接子进程退出，
      // 才有证据把该进程树从待确认集合移除；仅凭 exit 事件无法证明子树已排空。
      let treeStopConfirmed =
        process.platform === 'win32' && child !== null && confirmedTreeStops.has(child)
      if (
        !treeStopConfirmed &&
        process.platform === 'win32' &&
        child !== null &&
        killTreeAndWait !== undefined
      ) {
        treeStopConfirmed = await killTreeAndWait(child, stopGraceMs)
      }
      let exited: boolean
      let drained: boolean
      let confirmedExited: boolean
      let confirmedDrained: boolean
      if (treeStopConfirmed && child !== null) {
        confirmedTreeStops.add(child)
        exited = true
        drained = true
        confirmedExited = true
        confirmedDrained = true
      } else {
        killTree(entry, 'SIGTERM')
        exited = await waitForExit(entry, stopGraceMs)
        confirmedExited = exited
        if (!exited) {
          killTree(entry, 'SIGKILL')
          confirmedExited = await waitForExit(entry, 1_000)
        }
        // 包装器先死、dsh 子进程还在优雅退出时，「子进程退出」不等于「实例已停」：
        // dsh 仍占着工作区端口。此时宣布停止完成，紧随其后的 start 会撞端口，
        // 且旧 dsh 会被外部探测当成用户自己的 dsh 上报（见 docs/adr/0012）。
        // 因此停止语义是「整棵进程树排空」：等进程组里没有存活成员为止。
        const treeDrained = await waitForTreeDrain(entry)
        drained = treeDrained
        confirmedDrained = treeDrained
        if (!treeDrained) {
          // 排空超时：升级为强杀整组。强杀后进程组必然排空（内核回收），
          // 仍留一次短等待确认 —— 确认不了也不阻塞停止流程。
          killTree(entry, 'SIGKILL')
          confirmedDrained = await waitForTreeDrain(entry, 1_000)
        }
      }
      if (
        child !== null &&
        child.pid !== undefined &&
        confirmedExited &&
        (process.platform === 'win32' ? confirmedTreeStops.has(child) : confirmedDrained)
      ) {
        unconfirmedChildren.get(id)?.delete(child)
        if (unconfirmedChildren.get(id)?.size === 0) unconfirmedChildren.delete(id)
      }
      // 身份守卫:stop 期间可能有新 start 替换了条目,只删除自己持有的旧条目
      if (entries.get(id) === entry) entries.delete(id)
      // 必须显式放行启动队列:正常停止由 exit handler 的 settle 兜住,但子进程若处于
      // SIGKILL 也无效的 D 态/僵尸,exit 事件永不触发 → 停在 spawnSettledPromise 的
      // 队列任务永不返回,之后所有实例的 start 全部永久排队(settled 标志保证此处重复无害)
      entry.settleSpawn?.()
      // 状态归当前条目所有:停止期间被新 start 接管时,新一代可能已经发出 running,
      // 这里若再发 stopped 会把运行中的实例盖成已停止(启动与停止并发时的状态回退)。
      if (entries.get(id) === undefined) {
        emit(id, 'stopped', {
          detail: exited && drained ? '已停止' : '已强制停止（SIGKILL）'
        })
      }
    },

    async adopt(instance, external) {
      const id = instance.id
      await assertCurrentProfileIdle(instance)
      const existing = entries.get(id)
      if (existing) {
        // 已在运行(hub 自己拉起的或已接管的):不覆盖,只重播状态
        emit(id, existing.ready ? 'running' : 'starting', {
          version: existing.version,
          runtimeSource: existing.runtimeSource,
          ...(existing.port !== null ? { port: existing.port } : {}),
          detail: '实例已在运行，忽略重复接管'
        })
        return
      }
      // 接管的是用户自己的进程：取消此前可能排队的自动重启，避免又拉起一个 hub 副本。
      resetRestartProgress(id)
      const url = external.url ?? `http://127.0.0.1:${external.port}`
      entries.set(id, {
        child: null,
        url,
        port: external.port,
        // 外部进程的版本我们不去猜(hub 未安装、也不该回写):显式留空字符串,
        // 状态事件里由调用方决定是否展示
        version: '',
        runtimeSource: 'external',
        home: '',
        log: [],
        buffer: '',
        ready: true,
        stopping: false,
        timer: null,
        externalPid: external.pid
      })
      runtimeProfilePaths.set(id, profilePath(instance))
      emit(id, 'running', {
        port: external.port,
        runtimeSource: 'external',
        detail: `已接管本机运行的 dsh web（pid ${external.pid}${external.patch ? `，patch ${external.patch}` : ''}）`
      })
    },

    async stopAll() {
      // 应用退出：先封死自动重启，再等待在途重启的定时器与启动任务作废。
      disposed = true
      for (const id of restartStates.keys()) resetRestartProgress(id)
      // entries 以外，安装/端口分配/全局队列中的启动任务也必须作废，防止退出后再 spawn。
      const ids = new Set([...entries.keys(), ...pendingStartCounts.keys()])
      await Promise.all([...ids].map((id) => this.stop(id)))
      // 队列可能卡在安装等待上：退出路径有界等待；取消代已保证放弃等待后不会迟到 spawn。
      await Promise.race([
        startChain,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, stopAllDrainMs)
          timer.unref?.()
        })
      ])
    }
  }
  return manager
}
