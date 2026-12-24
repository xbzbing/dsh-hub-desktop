import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type {
  PluginAutoDisabled,
  PluginInfo,
  PluginInstallPlan,
  PluginMutationResult,
  PluginRegistryOption,
  PluginVersionCatalog,
  PluginVersionLock,
  PluginUpdateCheck
} from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { Icon } from '../../lib/icons'
import { fmtLogTime } from '../../lib/format'
import { runWithConcurrency } from '../../lib/concurrency'
import { ackAutoDisabled, isAutoDisabledAcked } from '../../lib/auto-disabled-ack'
import { pendingPluginUpgrade, trackPluginUpgrade } from '../../lib/plugin-upgrade-tracker'
import { pendingPluginInstalls, subscribePluginInstalls } from '../../lib/plugin-install-tracker'
import { useAppStore } from '../../store'
import {
  classifyCheckOutcome,
  filterPluginNames,
  initialCheckState,
  inventorySnapshotNotice,
  orderPluginsForDisplay,
  pluginApplyNotice,
  pluginCheckEligibility,
  pruneChecks,
  restoreChecks,
  type PluginCheckState
} from '../../lib/plugins-card-state'
import InstallPluginDialog from './InstallPluginDialog'
import type { InstallConfirmation } from './InstallPluginDialog'
import UpgradeConfirmDialog from './UpgradeConfirmDialog'
import PluginVersionDialog from './PluginVersionDialog'
import QueueUpgradeConfirmDialog from './QueueUpgradeConfirmDialog'
import PluginQueueToolbar from './PluginQueueToolbar'
import { canQueuePluginUpgrade } from '../../lib/plugin-upgrade-queue-ui'
import { usePluginQueueCompletion } from '../../lib/plugin-queue-completion'
import { pluginQueueIntents } from '../../lib/plugin-queue-intents'
import { pluginCheckSummary } from '../../lib/plugin-check-summary'
import {
  checkRejectionWasOccupancy,
  pluginOperationPreempts,
  type ProfileWindowSnapshot
} from '../../lib/plugin-check-window'
import {
  isActivePluginOperation,
  usePluginOperations,
  type PluginOperationsActivity
} from '../../lib/use-plugin-operations'
import { pluginOperationFeedback } from '../../lib/plugin-operation-feedback'
import { pluginOperationActivity } from '../../lib/plugin-operation-activity'
import type { UpgradeOutcome } from './UpgradeConfirmDialog'
import {
  PluginRow,
  RemovePluginModal,
  RestartPromptModal,
  type RemoveTarget,
  type RowBusy
} from './plugins-card-parts'

const BRIDGE = window.dshHub

/**
 * 一键检查的并发度：每个检查是一个独立的 `dsh plugin view` 子进程（联网），
 * 串行太慢、无上限并发会同时拉起过多子进程与请求，取一个折中的小并发。
 */
const CHECK_CONCURRENCY = 4

/** 行内操作全空闲的状态；未登记的插件行按它渲染。 */
const IDLE_ROW_BUSY: RowBusy = { upgrading: false, removing: false, toggling: false }

/** 升级二次确认目标：点行内「升级到 x」后先确认再执行。 */
interface UpgradeTarget {
  name: string
  version: string
  registry: PluginRegistryOption
}

/** 主进程返回 restart-required 时的重启提醒目标。 */
interface RestartPrompt {
  name: string
}

/** 实例详情的插件管理卡：列表、检查、安装与官方回执对应的生效提醒。 */
export default function PluginsCard(props: {
  t: Translator
  instanceId: string
  onOperationState?: (state: PluginOperationsActivity) => void
}): ReactNode {
  const { t, instanceId, onOperationState } = props
  const toast = useAppStore((state) => state.toast)
  const language = useAppStore((state) => state.language)
  const setPendingOpen = useAppStore((state) => state.setPendingOpen)
  const appendActivity = useAppStore((state) => state.appendActivity)
  /** 领取「已自动禁用」提示的发送权（每实例每个 dsh 版本只发一次）。 */
  const notifyAutoDisabledOnce = useAppStore((state) => state.notifyAutoDisabledOnce)
  const workspaceConnected = useAppStore((state) => state.workspaceConnected[instanceId] ?? false)

  /** 把一条插件操作日志写入实例底部信息栏（与运行时状态同一时间线）。 */
  const logActivity = useCallback(
    (detail: string): void => {
      appendActivity(instanceId, { source: 'runtime', at: new Date().toISOString(), detail })
    },
    [appendActivity, instanceId]
  )

  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [checks, setChecks] = useState<Record<string, PluginCheckState>>({})
  const [busy, setBusy] = useState<Record<string, RowBusy>>({})
  const [showInstall, setShowInstall] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null)
  const [upgradeTarget, setUpgradeTarget] = useState<UpgradeTarget | null>(null)
  const [queueTarget, setQueueTarget] = useState<UpgradeTarget | null>(null)
  const [versionTarget, setVersionTarget] = useState<{
    plugin: PluginInfo
    catalog?: PluginVersionCatalog
    queued?: boolean
  } | null>(null)
  const [policyBusy, setPolicyBusy] = useState<Record<string, boolean>>({})
  const policyRevision = useRef(new Map<string, number>())
  const policyOverrides = useRef(new Map<string, PluginVersionLock | null>())
  const checksInFlight = useRef(new Set<string>())
  /**
   * 检查代号：新一批检查开始时自增，令上一批仍在跑的结果作废。
   */
  const checkGeneration = useRef(0)
  /** 批量检查的同步占位：与渲染无关，保证连点两次也只起一批。 */
  const batchRunning = useRef(false)
  const [restartPrompt, setRestartPrompt] = useState<RestartPrompt | null>(null)
  /** 上次「检查更新」完成时刻（对整卡的批量或单条检查都刷新）；null = 本会话尚未检查。 */
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null)
  /** 上次运行时核对中被自动禁用的插件（界面提示用）；null = 无。 */
  const [autoDisabled, setAutoDisabled] = useState<PluginAutoDisabled[] | null>(null)
  const [checkingAll, setCheckingAll] = useState(false)
  /** 本次忙碌期是否已提示过「使用稳定清单快照」；拿到新清单后复位。 */
  const inventoryNotified = useRef(false)
  /** 名称/包名搜索关键词：只影响列表展示与批量检查范围，不改数据。 */
  const [filter, setFilter] = useState('')
  /** 按关键词过滤后的列表，再把已禁用插件沉到末尾；两者都不改变组内的包名升序。 */
  const visiblePlugins =
    plugins === null ? null : orderPluginsForDisplay(filterPluginNames(plugins, filter))

  /**
   * 拉取插件列表与持久化的检查状态。keepChecks=true 时保留内存里的检查结果（只按最新列表
   * 剪除已卸载插件的项），用于安装/升级/卸载后刷新；缺省（初次加载 / 手动刷新）用持久化状态
   * 重建——用户切走再回来（或重启应用）仍能看到可升级标记与「检查中…」。
   */
  const load = useCallback(
    async (options?: { keepChecks?: boolean }): Promise<void> => {
      if (!BRIDGE) return
      setLoading(true)
      setLoadError(null)
      const [result, state] = await Promise.all([
        BRIDGE.plugin.list(instanceId, language),
        BRIDGE.plugin.checkState(instanceId)
      ])
      setLoading(false)
      if (result.ok) {
        const currentPlugins = result.value.map((plugin) => ({
          ...plugin,
          versionLock: policyOverrides.current.has(plugin.name)
            ? policyOverrides.current.get(plugin.name)
            : (plugin.versionLock ?? (state.ok ? state.value.versionLocks?.[plugin.name] : null))
        }))
        setPlugins(currentPlugins)
        // 忙碌期读回的是稳定清单快照：结论只在提示一次，卡片里不留快照日志行。
        const snapshotAt = currentPlugins.find(
          (plugin) => plugin.inventorySnapshotAt
        )?.inventorySnapshotAt
        const snapshotNotice = inventorySnapshotNotice({
          snapshotAt,
          notified: inventoryNotified.current
        })
        inventoryNotified.current = snapshotNotice.notified
        if (snapshotNotice.notify && snapshotAt) {
          toast(
            'info',
            t('detail.plugin.queue.inventoryCachedTitle'),
            t('detail.plugin.queue.inventoryCached', { time: fmtLogTime(snapshotAt) })
          )
        }
        if (options?.keepChecks) {
          const names = currentPlugins
            .filter((plugin) => !plugin.versionLock && plugin.updateCheckable)
            .map((plugin) => plugin.name)
          setChecks((prev) => {
            const next = pruneChecks(prev, names)
            for (const plugin of currentPlugins) {
              const result = next[plugin.name]?.result
              if (result && result.current !== plugin.version) delete next[plugin.name]
            }
            return next
          })
        } else {
          setChecks(restoreChecks(currentPlugins, state.ok ? state.value : null))
        }
        if (state.ok) {
          setLastCheckedAt(state.value.lastCheckedAt)
          const disabled = state.value.autoDisabled
          const dshVersion = disabled[0]?.dshVersion ?? ''
          // 用户已确认过这一批（「确定」记在 localStorage，刷新与应用重启后依然有效）时，
          // 提示条与一次性提示都不再出现；dsh 版本再次变更会重新提示。
          const acked =
            disabled.length > 0 && isAutoDisabledAcked(localStorage, instanceId, dshVersion)
          setAutoDisabled(disabled.length > 0 && !acked ? disabled : null)
          // 同一次自动禁用只提示一次：发送权记在 store 里（同步判定），
          // 因此并发的两次加载（dev StrictMode 会双调用挂载 effect）与组件重挂载都不会重复弹。
          if (disabled.length > 0 && !acked && notifyAutoDisabledOnce(instanceId, dshVersion)) {
            const list = disabled.map((item) => item.name).join(t('common.listSeparator'))
            logActivity(t('detail.plugin.log.autoDisabled', { dshVersion, list }))
            toast(
              'err',
              t('detail.plugin.autoDisabledTitle'),
              t('detail.plugin.autoDisabledBody', {
                dshVersion,
                list
              })
            )
          }
        }
      } else {
        setLoadError(result.message)
        setPlugins([])
        // 列表都拿不到属于异常信息：写入信息栏留痕，界面同时显示行内错误。
        logActivity(t('detail.plugin.log.loadFailed', { msg: result.message }))
      }
    },
    [instanceId, language, logActivity, t, toast, notifyAutoDisabledOnce]
  )

  useEffect(() => {
    void load()
  }, [load])

  /** 后台安装：对话框收起后仍在执行的安装由登记表驱动，卡头显示进度，卡片重挂载后也能看到。 */
  const backgroundInstalls = useSyncExternalStore(subscribePluginInstalls, () =>
    pendingPluginInstalls(instanceId)
  )
  const unresolvedQueueIntents = useSyncExternalStore(pluginQueueIntents.subscribe, () =>
    pluginQueueIntents.list(instanceId)
  )
  /**
   * 上一次次渲染的在飞安装数量：减少说明有一次安装收尾，刷新列表以取到最新状态
   * （对话框收起后本卡是唯一收尾方）。计数不变时不再触发，不会自激刷新。
   */
  const backgroundInstallCount = backgroundInstalls.length
  const lastBackgroundInstallCount = useRef(backgroundInstallCount)
  useEffect(() => {
    const previous = lastBackgroundInstallCount.current
    lastBackgroundInstallCount.current = backgroundInstallCount
    if (backgroundInstallCount < previous) void load({ keepChecks: true })
  }, [backgroundInstallCount, load])

  /** 「确定」：记下这一批的确认（刷新与应用重启后都不再提示），并立即收起提示条。 */
  const dismissAutoDisabled = (): void => {
    const dshVersion = autoDisabled?.[0]?.dshVersion ?? ''
    if (dshVersion !== '') ackAutoDisabled(localStorage, instanceId, dshVersion)
    setAutoDisabled(null)
  }

  const rowBusy = (name: string): RowBusy => busy[name] ?? IDLE_ROW_BUSY
  const setRowBusy = (name: string, patch: Partial<RowBusy>): void =>
    setBusy((prev) => ({ ...prev, [name]: { ...(prev[name] ?? IDLE_ROW_BUSY), ...patch } }))

  /**
   * 接管「放到后台」的升级：确认框收起后升级仍由发起它的插件卡执行，用户切走再回来时
   * 本卡是新的挂载，行内「升级中」与结束后的刷新都要按登记表补上。
   */
  const adoptedUpgrades = useRef(new Map<string, Promise<unknown>>())
  useEffect(() => {
    if (plugins === null) return
    for (const plugin of plugins) {
      const task = pendingPluginUpgrade(instanceId, plugin.name)
      if (task === null) {
        adoptedUpgrades.current.delete(plugin.name)
        continue
      }
      // 同一次升级只接管一次；结束回调按登记的任务比对，旧任务不覆盖后来发起的新任务。
      if (adoptedUpgrades.current.get(plugin.name) === task) continue
      adoptedUpgrades.current.set(plugin.name, task)
      setRowBusy(plugin.name, { upgrading: true })
      void task.finally(() => {
        if (adoptedUpgrades.current.get(plugin.name) !== task) return
        adoptedUpgrades.current.delete(plugin.name)
        setRowBusy(plugin.name, { upgrading: false })
        // 与 performUpgrade 的收尾同口径：升级后旧版本的可升级标记失效，先清掉再刷新。
        setChecks((prev) => {
          const next = { ...prev }
          delete next[plugin.name]
          return next
        })
        void load({ keepChecks: true })
      })
    }
  }, [plugins, instanceId, load])

  const checkOf = (name: string): PluginCheckState => checks[name] ?? initialCheckState
  const localMutationPending =
    backgroundInstalls.length > 0 ||
    unresolvedQueueIntents.length > 0 ||
    Object.values(busy).some((row) => row.upgrading || row.removing || row.toggling)
  const {
    operations,
    error: operationError,
    refresh: refreshOperations
  } = usePluginOperations(instanceId, localMutationPending, (operation) => {
    const msg = operation.error ?? t('detail.plugin.operation.error')
    const logKey =
      operation.kind === 'install'
        ? 'detail.plugin.log.installFailed'
        : operation.kind === 'upgrade'
          ? 'detail.plugin.log.upgradeFailed'
          : 'detail.plugin.log.removeFailed'
    const toastKey =
      operation.kind === 'install'
        ? 'detail.plugin.installFailed'
        : operation.kind === 'upgrade'
          ? 'detail.plugin.upgradeFailed'
          : 'detail.plugin.removeFailed'
    const spec = operation.targetVersion
      ? `${operation.name}@${operation.targetVersion}`
      : operation.name
    logActivity(t(logKey, { name: operation.name, spec, msg }))
    toast('err', t(toastKey, { msg }))
  })
  const activeOperations = operations.filter(isActivePluginOperation)
  useEffect(() => {
    pluginQueueIntents.observe(operations)
    onOperationState?.({
      instanceId,
      operations,
      error: operationError,
      onChanged: refreshOperations
    })
    for (const operation of operations.filter(isActivePluginOperation)) {
      const target = operation.targetVersion
        ? `${operation.name}@${operation.targetVersion}`
        : operation.name
      pluginOperationActivity.observe(operation, () =>
        logActivity(
          [target, t(`detail.plugin.operation.${operation.phase}`), operation.detail]
            .filter(Boolean)
            .join(' · ')
        )
      )
    }
  }, [instanceId, operations, operationError, onOperationState, logActivity, t, refreshOperations])
  const previousActiveOperations = useRef(new Set<string>())
  const inventoryRefreshPending = useRef(false)
  useEffect(() => {
    const active = new Set(
      operations.filter(isActivePluginOperation).map((operation) => operation.operationId)
    )
    const completed = operations.some(
      (operation) =>
        previousActiveOperations.current.has(operation.operationId) &&
        !active.has(operation.operationId)
    )
    previousActiveOperations.current = active
    if (completed) inventoryRefreshPending.current = true
    const executing = operations.some(
      (operation) =>
        isActivePluginOperation(operation) && !['queued', 'paused'].includes(operation.phase)
    )
    if (inventoryRefreshPending.current && !executing) {
      inventoryRefreshPending.current = false
      void load({ keepChecks: true })
    }
  }, [operations, load])
  const profileBusy = localMutationPending || activeOperations.length > 0
  const eligibility = (plugin: PluginInfo): ReturnType<typeof pluginCheckEligibility> =>
    pluginCheckEligibility(
      plugin,
      profileBusy ||
        policyBusy[plugin.name] ||
        checksInFlight.current.has(plugin.name) ||
        ['queued', 'checking'].includes(checkOf(plugin.name).status)
    )
  const eligibleCount =
    visiblePlugins?.filter((plugin) => eligibility(plugin) === 'eligible').length ?? 0

  const toggleVersionLock = async (plugin: PluginInfo): Promise<void> => {
    if (profileBusy || policyBusy[plugin.name]) return
    setPolicyBusy((prev) => ({ ...prev, [plugin.name]: true }))
    const result = await BRIDGE.plugin.setVersionLocked(
      instanceId,
      plugin.name,
      !plugin.versionLock
    )
    setPolicyBusy((prev) => ({ ...prev, [plugin.name]: false }))
    if (!result.ok) {
      toast('err', t('detail.plugin.lockFailed'), result.message)
      return
    }
    policyRevision.current.set(plugin.name, (policyRevision.current.get(plugin.name) ?? 0) + 1)
    policyOverrides.current.set(plugin.name, result.value)
    setPlugins(
      (prev) =>
        prev?.map((item) =>
          item.name === plugin.name ? { ...item, versionLock: result.value } : item
        ) ?? null
    )
    setChecks((prev) => {
      const next = { ...prev }
      delete next[plugin.name]
      return next
    })
    setVersionTarget((prev) => (prev?.plugin.name === plugin.name ? null : prev))
    setUpgradeTarget((prev) => (prev?.name === plugin.name ? null : prev))
  }

  /**
   * 读主进程的 profile 写窗口状态：当前是否被插件操作占用，以及窗口取得次数（epoch）。
   * 读不到（IPC 失败）按「未知」返回 null，调用方不据此改变决定。
   */
  const readProfileWindow = async (): Promise<ProfileWindowSnapshot> => {
    if (!BRIDGE) return null
    // 读不到就重试一次；仍读不到按「未知」处理，调用方不据此改变决定。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await BRIDGE.plugin.profileWindow(instanceId).catch(() => null)
      if (result !== null && result.ok) return result.value
    }
    return null
  }

  /**
   * 一次检查结果写入底部信息栏：有更新与异常（不兼容 / 无法判定）各记一条；
   * 「已是最新」不记 —— 每次检查都写会让信息栏被无信息量的行刷满。
   */
  const logCheckOutcome = (result: PluginUpdateCheck): void => {
    const outcome = classifyCheckOutcome(result)
    if (outcome === 'update') {
      logActivity(
        t('detail.plugin.log.updateAvailable', {
          name: result.name,
          latest: result.latest,
          current: result.current
        })
      )
    } else if (outcome === 'incompatible') {
      logActivity(
        t('detail.plugin.log.incompatible', {
          name: result.name,
          latest: result.latest,
          peer: result.dshPeer ?? '—',
          current: result.dshVersion ?? '—'
        })
      )
    }
  }

  /** 检查单个插件；返回是否成功（供批量检查汇总）。 */
  const runCheck = async (name: string): Promise<void> => {
    if (!BRIDGE) return
    const plugin = plugins?.find((item) => item.name === name)
    if (
      !plugin ||
      pluginCheckEligibility(
        plugin,
        profileBusy || policyBusy[name] || checksInFlight.current.has(name)
      ) !== 'eligible'
    )
      return
    const revision = policyRevision.current.get(name) ?? 0
    if (policyOverrides.current.get(name)) return
    // 先同步占位再读窗口：随后开始的批量检查不会把这一行重复排进去。
    const generation = checkGeneration.current
    checksInFlight.current.add(name)
    const window = await readProfileWindow()
    if (window?.busy === true) {
      // profile 正被占用（插件操作或只读预览）：不发起，也不把它当成检查结果。
      checksInFlight.current.delete(name)
      toast('info', t('detail.plugin.checkAbortedTitle'), t('detail.plugin.profileBusy'))
      return
    }
    setChecks((prev) => ({ ...prev, [name]: { status: 'checking', result: null, error: null } }))
    const result = await BRIDGE.plugin.check(instanceId, name)
    checksInFlight.current.delete(name)
    if (checkGeneration.current !== generation) {
      // 期间开始了新一批检查：结果作废并回到未检查。
      setChecks((prev) => {
        const next = { ...prev }
        delete next[name]
        return next
      })
      return
    }
    if (!result.ok && checkRejectionWasOccupancy(result, window, await readProfileWindow())) {
      // 失败来自窗口占用：回到未检查，不把「profile 忙碌」显示成检查失败。
      setChecks((prev) => {
        const next = { ...prev }
        delete next[name]
        return next
      })
      toast('info', t('detail.plugin.checkAbortedTitle'), t('detail.plugin.profileBusy'))
      return
    }
    if ((policyRevision.current.get(name) ?? 0) !== revision || policyOverrides.current.get(name))
      return
    if (result.ok) {
      setChecks((prev) => ({
        ...prev,
        [name]: { status: 'done', result: result.value, error: null }
      }))
      logCheckOutcome(result.value)
    } else {
      setChecks((prev) => ({
        ...prev,
        [name]: { status: 'error', result: null, error: result.message }
      }))
      logActivity(t('detail.plugin.log.checkFailed', { name, msg: result.message }))
    }
    setLastCheckedAt(new Date().toISOString())
  }

  /**
   * 一键批量检查当前列表里可检查插件的更新：小并发（CHECK_CONCURRENCY）同时进行，避免串行过慢，
   * 也不至于同时拉起过多子进程；批量期间单行检查按钮锁定，保证同一时刻只有系统检查在跑。
   * 范围跟随搜索结果；本地/GitHub 安装的插件由用户自行维护版本，不查 npm，批量时直接跳过。
   * 用户切换界面时本函数继续执行到结束（结果由主进程落盘，回来仍能看到标记）。
   * 是否被插件操作抢占以主进程的 profile 窗口状态为准（发起前、返回后各读一次），因此与本卡是否
   * 还挂载无关——用户切走再回来发起的操作同样能让本批收手：
   * - 操作窗口（安装/升级/卸载/启用禁用/版本锁定/队列执行）出现即收手，剩余检查停止；
   * - 只读窗口（确认区预览、队列预约）不收手：撞上占用的那一次失败不算数，计入「跳过」。
   * 信息栏按类别汇总各记一行（可升级 / 不兼容 / 失败），不逐插件刷屏。
   */
  const runCheckAll = async (): Promise<void> => {
    if (!BRIDGE || visiblePlugins === null || checkingAll || batchRunning.current) return
    // 只检查当前搜索结果里的插件：与列表展示一致，用户搜到谁就查谁。
    const targets = visiblePlugins.filter((plugin) => eligibility(plugin) === 'eligible')
    const scheduledRevisions = new Map(
      targets.map((plugin) => [plugin.name, policyRevision.current.get(plugin.name) ?? 0])
    )
    const skipped = { locked: 0, source: 0, busy: 0 }
    for (const plugin of visiblePlugins) {
      const reason = eligibility(plugin)
      if (reason !== 'eligible') skipped[reason]++
    }
    if (targets.length === 0) return
    // 同步占位：读取窗口之前就锁定，连点两次不会起两批。
    batchRunning.current = true
    setCheckingAll(true)
    const generation = ++checkGeneration.current
    try {
      const startWindow = await readProfileWindow()
      /** 本批期间出现过插件操作：剩余检查停止。 */
      let preempted = false
      for (const plugin of targets) {
        setChecks((prev) => ({
          ...prev,
          [plugin.name]: { status: 'queued', result: null, error: null }
        }))
      }
      const updated: string[] = []
      const incompatible: string[] = []
      const failed: string[] = []
      let checkedCount = 0
      await runWithConcurrency(targets, CHECK_CONCURRENCY, async (plugin) => {
        if (preempted || checkGeneration.current !== generation) return
        // 发起前问主进程：出现过插件操作就此收手；只是被只读窗口占用则这一项先不查。
        const before = await readProfileWindow()
        if (pluginOperationPreempts(startWindow, before)) {
          preempted = true
          return
        }
        if (before?.busy === true) {
          skipped.busy++
          setChecks((prev) => {
            const next = { ...prev }
            delete next[plugin.name]
            return next
          })
          return
        }
        if (
          policyOverrides.current.get(plugin.name) ||
          scheduledRevisions.get(plugin.name) !== (policyRevision.current.get(plugin.name) ?? 0)
        ) {
          skipped.locked++
          return
        }
        const revision = policyRevision.current.get(plugin.name) ?? 0
        checksInFlight.current.add(plugin.name)
        setChecks((prev) => ({
          ...prev,
          [plugin.name]: { status: 'checking', result: null, error: null }
        }))
        const result = await BRIDGE.plugin.check(instanceId, plugin.name)
        checksInFlight.current.delete(plugin.name)
        if (checkGeneration.current !== generation) return
        // 返回后再问一次：操作窗口出现即整批收手；这次失败若来自本次检查期间的占用则不算失败。
        // 成功的检查结果照常记录。
        const after = await readProfileWindow()
        const operation = pluginOperationPreempts(startWindow, after)
        if (operation) preempted = true
        if (!result.ok && (operation || checkRejectionWasOccupancy(result, before, after))) {
          // 「已检查」只计有结论的项：这一项作废，回到未检查，计入跳过。
          skipped.busy++
          setChecks((prev) => {
            const next = { ...prev }
            delete next[plugin.name]
            return next
          })
          return
        }
        checkedCount++
        if (
          (policyRevision.current.get(plugin.name) ?? 0) !== revision ||
          policyOverrides.current.get(plugin.name)
        )
          return
        if (result.ok) {
          setChecks((prev) => ({
            ...prev,
            [plugin.name]: { status: 'done', result: result.value, error: null }
          }))
          const outcome = classifyCheckOutcome(result.value)
          if (outcome === 'update') updated.push(`${plugin.name} ${result.value.latest}`)
          else if (outcome === 'incompatible')
            incompatible.push(`${plugin.name} ${result.value.latest}`)
        } else {
          setChecks((prev) => ({
            ...prev,
            [plugin.name]: { status: 'error', result: null, error: result.message }
          }))
          failed.push(`${plugin.name}: ${result.message}`)
        }
      })
      if (checkGeneration.current !== generation) return
      if (preempted || pluginOperationPreempts(startWindow, await readProfileWindow())) {
        // 插件操作抢占了 profile：本批未落定的行回到未检查，结论只在信息栏留一条。
        setChecks((prev) => {
          const next = { ...prev }
          for (const plugin of targets) {
            const status = next[plugin.name]?.status
            if (status === 'queued' || status === 'checking') delete next[plugin.name]
          }
          return next
        })
        setLastCheckedAt(new Date().toISOString())
        logActivity(t('detail.plugin.log.checkAllAborted', { count: checkedCount }))
        // 收手前已记录的真实失败仍要留痕，否则行内红字在信息栏里没有对应条目。
        if (failed.length > 0) {
          logActivity(
            t('detail.plugin.log.checkAllFailed', {
              count: failed.length,
              list: failed.join(t('common.listSeparator'))
            })
          )
        }
        toast(
          'info',
          t('detail.plugin.checkAbortedTitle'),
          t('detail.plugin.checkAbortedBody', { count: checkedCount })
        )
        return
      }
      setLastCheckedAt(new Date().toISOString())
      // 结论只走右下角 toast 与底部信息栏：插件卡内不留批量检查的日志行。
      const summary = pluginCheckSummary(t, {
        checked: checkedCount,
        updates: updated.length,
        incompatible: incompatible.length,
        failed: failed.length,
        skipped
      })
      logActivity(summary.log)
      toast(summary.kind, t('detail.plugin.checkResult.title'), summary.detail)
      const separator = t('common.listSeparator')
      if (updated.length > 0) {
        logActivity(
          t('detail.plugin.log.checkAllUpdates', {
            count: updated.length,
            list: updated.join(separator)
          })
        )
      }
      if (incompatible.length > 0) {
        logActivity(
          t('detail.plugin.log.checkAllIncompatible', {
            count: incompatible.length,
            list: incompatible.join(separator)
          })
        )
      }
      if (failed.length > 0) {
        logActivity(
          t('detail.plugin.log.checkAllFailed', {
            count: failed.length,
            list: failed.join(separator)
          })
        )
      }
    } finally {
      batchRunning.current = false
      setCheckingAll(false)
    }
  }

  /**
   * 改动后的提示：按 dsh 官方回执与实例运行状态决定——
   * 未运行 → 已保存，下次启动生效；applied → 已即时生效；restart-required → 提示重启。
   */
  const afterMutation = (
    name: string,
    application: PluginMutationResult['application'],
    refreshWarning?: string
  ): void => {
    const notice = pluginApplyNotice({
      running: useAppStore.getState().statuses[instanceId]?.status === 'running',
      application
    })
    if (refreshWarning) {
      logActivity(refreshWarning)
      toast('warn', t('detail.plugin.mutationDone'), refreshWarning)
      if (notice === 'restart-required') setRestartPrompt({ name })
      return
    }
    if (notice === 'restart-required') {
      logActivity(t('detail.plugin.log.restartHint', { name }))
      setRestartPrompt({ name })
      return
    }
    if (notice === 'saved') {
      logActivity(t('detail.plugin.log.savedHint', { name }))
      toast('ok', t('detail.plugin.mutationDone'), t('detail.plugin.savedHint', { name }))
      return
    }
    if (notice === 'overridden') {
      logActivity(t('detail.plugin.overriddenHint', { name }))
      toast('warn', t('detail.plugin.mutationDone'), t('detail.plugin.overriddenHint', { name }))
      return
    }
    logActivity(t('detail.plugin.log.appliedHint', { name }))
    toast('ok', t('detail.plugin.mutationDone'), t('detail.plugin.appliedHint', { name }))
  }

  usePluginQueueCompletion(operations, (operation) => {
    logActivity(
      t('detail.plugin.log.upgraded', {
        name: operation.name,
        version: operation.targetVersion ?? '—'
      })
    )
    setChecks((prev) => {
      const next = { ...prev }
      delete next[operation.name]
      return next
    })
    afterMutation(operation.name, operation.result!.application, operation.result!.refreshWarning)
  })

  /**
   * 升级执行与收尾：留痕、清掉该插件的检查标记、刷新列表，最后按生效口径提示。
   * 失败把 message 交回二次确认对话框就地显示，对话框据此保持打开。
   * `registry` 是二次确认里选定的安装源，与解析所用同源。
   */
  const performUpgrade = async (
    name: string,
    version: string,
    registry: PluginRegistryOption,
    securityAcknowledged: boolean,
    compatibilityAcknowledged: boolean,
    operationId: string
  ): Promise<UpgradeOutcome> => {
    if (!BRIDGE) return { ok: false }
    if (
      policyOverrides.current.get(name) ||
      plugins?.find((item) => item.name === name)?.versionLock
    )
      return { ok: false, message: t('detail.plugin.unlockVersion') }
    const releaseFeedback = pluginOperationFeedback.begin(instanceId, operationId)
    try {
      setRowBusy(name, { upgrading: true })
      logActivity(t('detail.plugin.log.upgrading', { name, version }))
      // 登记在飞升级：确认框可「放到后台」，本卡卸载后重新挂载时据此认出这行仍在升级。
      const result = await trackPluginUpgrade(
        instanceId,
        name,
        BRIDGE.plugin.upgrade(instanceId, name, version, {
          registry,
          securityAcknowledged,
          compatibilityAcknowledged,
          operationId
        })
      )
      setRowBusy(name, { upgrading: false })
      if (!result.ok) {
        logActivity(t('detail.plugin.log.upgradeFailed', { name, msg: result.message }))
        // 标题只留插件名，失败原因与处置建议放明细行，避免长文案挤爆标题。
        toast('err', t('detail.plugin.upgradeFailed', { msg: name }), result.message)
        pluginOperationFeedback.acknowledge(instanceId, operationId)
        return { ok: false, message: result.message }
      }
      logActivity(t('detail.plugin.log.upgraded', { name, version }))
      // 升级后该插件版本已变，自身旧检查结果失效——清掉它，其它插件的检查状态保留。
      setChecks((prev) => {
        const next = { ...prev }
        delete next[name]
        return next
      })
      await load({ keepChecks: true })
      afterMutation(name, result.value.application, result.value.refreshWarning)
      return { ok: true }
    } finally {
      releaseFeedback()
    }
  }

  /** 启用/禁用插件：改 profile 的加载清单，禁用后仍在列表可见（可升级/卸载/再启用）。
   *  启用不兼容插件时，主进程先授予 allow-version --accept-risk 豁免，这里把该操作写入信息栏。 */
  const runToggle = async (name: string, enabled: boolean): Promise<void> => {
    if (!BRIDGE) return
    setRowBusy(name, { toggling: true })
    logActivity(
      enabled
        ? t('detail.plugin.log.enabling', { name })
        : t('detail.plugin.log.disabling', { name })
    )
    const result = await BRIDGE.plugin.setEnabled(instanceId, name, enabled)
    setRowBusy(name, { toggling: false })
    if (!result.ok) {
      const key = enabled ? 'detail.plugin.log.enableFailed' : 'detail.plugin.log.disableFailed'
      const toastKey = enabled ? 'detail.plugin.enableFailed' : 'detail.plugin.disableFailed'
      logActivity(t(key, { name, msg: result.message }))
      toast('err', t(toastKey, { msg: result.message }))
      return
    }
    logActivity(t(enabled ? 'detail.plugin.log.enabled' : 'detail.plugin.log.disabled', { name }))
    // 启用不兼容插件时主进程已授予精确版本豁免（用户接受风险）：信息栏留痕，并再次明示风险。
    if (enabled && result.value.exemptionGranted !== null) {
      const { pluginVersion, dshVersion } = result.value.exemptionGranted
      logActivity(
        t('detail.plugin.log.exemptionGranted', { name, version: pluginVersion, dshVersion })
      )
      toast(
        'warn',
        t('detail.plugin.exemptionGrantedTitle'),
        t('detail.plugin.exemptionGrantedBody', { name, version: pluginVersion, dshVersion })
      )
    }
    await load({ keepChecks: true })
    afterMutation(name, result.value.application)
  }

  const confirmRemove = async (): Promise<void> => {
    if (!BRIDGE || !removeTarget) return
    const { name } = removeTarget
    const operationId = crypto.randomUUID()
    const releaseFeedback = pluginOperationFeedback.begin(instanceId, operationId)
    try {
      setRemoveTarget(null)
      setRowBusy(name, { removing: true })
      logActivity(t('detail.plugin.log.removing', { name }))
      const result = await BRIDGE.plugin.remove(instanceId, name, { operationId })
      setRowBusy(name, { removing: false })
      if (!result.ok) {
        logActivity(t('detail.plugin.log.removeFailed', { name, msg: result.message }))
        toast('err', t('detail.plugin.removeFailed', { msg: result.message }))
        pluginOperationFeedback.acknowledge(instanceId, operationId)
        return
      }
      logActivity(t('detail.plugin.log.removed', { name }))
      policyOverrides.current.delete(name)
      policyRevision.current.set(name, (policyRevision.current.get(name) ?? 0) + 1)
      await load({ keepChecks: true })
      afterMutation(name, result.value.application, result.value.refreshWarning)
    } finally {
      releaseFeedback()
    }
  }

  /** 安装开始：信息栏留痕（安装由对话框执行，失败错误就地显示在对话框内）。 */
  const logInstallStart = (plan: PluginInstallPlan): void => {
    logActivity(t('detail.plugin.log.installing', { spec: plan.installSpec }))
  }

  /** 安装成功：留痕 + 刷新列表 + 生效提示（对话框随后自行关闭）。 */
  const finishInstall = async (
    plan: PluginInstallPlan,
    confirmation: InstallConfirmation
  ): Promise<void> => {
    logActivity(t('detail.plugin.log.installed', { spec: plan.installSpec }))
    await load({ keepChecks: true })
    afterMutation(
      plan.packageName ?? plan.installSpec,
      confirmation.application,
      confirmation.refreshWarning
    )
  }

  /** 安装失败：信息栏留痕（错误同时就地显示在对话框内）。 */
  const logInstallFailed = (plan: PluginInstallPlan, message: string): void => {
    logActivity(t('detail.plugin.log.installFailed', { spec: plan.installSpec, msg: message }))
  }

  const confirmRestart = (): void => {
    if (!restartPrompt || !BRIDGE) return
    setRestartPrompt(null)
    // 重启期间工作区开着则置 pendingOpen，由 running 状态事件自动重开（与详情页重启同路径）。
    if (workspaceConnected) setPendingOpen(instanceId)
    void BRIDGE.runtime.restart(instanceId).then((result) => {
      if (!result.ok) toast('err', t('detail.restartFailed'), result.message)
    })
  }

  const openLink = (url: string | null): void => {
    if (!url || !BRIDGE) return
    void BRIDGE.plugin.openExternal(url).then((result) => {
      if (!result.ok) toast('err', t('detail.plugin.openLinkFailed'), result.message)
    })
  }

  return (
    <div className="card plugins-card selectable" data-testid="plugins-card">
      <div className="card-head" data-testid="plugins-card-header">
        <div className="row" style={{ gap: 10 }}>
          <h3>{t('detail.plugin.title')}</h3>
          {/* 名称/包名搜索：过滤当前列表（含批量检查范围），数据不重新拉取。 */}
          <label className="search plugin-search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={t('detail.plugin.searchPlaceholder')}
              aria-label={t('detail.plugin.searchLabel')}
              autoComplete="off"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              data-testid="plugins-filter-input"
            />
          </label>
        </div>
        <div className="row plugins-card-head-actions">
          <PluginQueueToolbar
            t={t}
            instanceId={instanceId}
            operations={operations}
            error={operationError}
            onChanged={refreshOperations}
          />
          {/* 后台安装：对话框已收起、安装仍在执行时显示在装规格；结束后自动消失并刷新列表。 */}
          {backgroundInstalls.length > 0 && (
            <span className="meta" data-testid="plugins-background-install">
              {t('detail.plugin.installBackgroundRunning', {
                specs: backgroundInstalls.join(t('common.listSeparator'))
              })}
            </span>
          )}
          {/* 上次检查更新时刻：本会话内任一检查（单条或批量）完成即刷新，紧邻刷新按钮左侧。 */}
          {lastCheckedAt !== null && (
            <span className="meta plugin-last-checked" data-testid="plugins-last-checked">
              {t('detail.plugin.lastChecked', { time: fmtLogTime(lastCheckedAt) })}
            </span>
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => void load()}
            disabled={loading}
            data-testid="plugins-refresh-btn"
          >
            <Icon name="refresh" /> {t('detail.plugin.refresh')}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => void runCheckAll()}
            disabled={checkingAll || visiblePlugins === null || eligibleCount === 0}
            data-testid="plugins-check-all-btn"
          >
            <Icon name="sync" />
            {checkingAll
              ? t('detail.plugin.checkingAll')
              : t('detail.plugin.checkCurrentList', { count: eligibleCount })}
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => setShowInstall(true)}
            disabled={profileBusy}
            data-testid="plugins-install-btn"
          >
            <Icon name="plus" /> {t('detail.plugin.install')}
          </button>
        </div>
      </div>

      {autoDisabled !== null && (
        <section
          className="plugin-auto-disabled"
          aria-labelledby="plugins-auto-disabled-title"
          data-testid="plugins-auto-disabled"
        >
          <span className="plugin-auto-disabled-icon" aria-hidden="true">
            <Icon name="alert" />
          </span>
          <div className="plugin-auto-disabled-body">
            <strong id="plugins-auto-disabled-title">{t('detail.plugin.autoDisabledTitle')}</strong>
            <p>
              {t('detail.plugin.autoDisabledSummary', {
                dshVersion: autoDisabled[0]?.dshVersion ?? ''
              })}
            </p>
            <ul className="plugin-auto-disabled-list">
              {autoDisabled.map((item) => (
                <li key={item.name}>{item.name}</li>
              ))}
            </ul>
            <p className="plugin-auto-disabled-hint">{t('detail.plugin.autoDisabledHint')}</p>
          </div>
          <button
            className="btn btn-secondary btn-sm plugin-auto-disabled-dismiss"
            onClick={dismissAutoDisabled}
            data-testid="plugins-auto-disabled-dismiss"
          >
            {t('detail.plugin.autoDisabledDismiss')}
          </button>
        </section>
      )}

      {loadError !== null && (
        <p className="meta err-text" data-testid="plugins-load-error">
          {t('detail.plugin.loadFailed', { msg: loadError })}
        </p>
      )}

      {loadError === null && loading && plugins === null && (
        <p className="meta">{t('detail.plugin.loading')}</p>
      )}

      {loadError === null && plugins !== null && plugins.length === 0 && (
        <p className="meta" data-testid="plugins-empty">
          {t('detail.plugin.empty')}
        </p>
      )}

      {/* 关键词没命中任何插件：与「一个都没装」区分开，清空搜索即可恢复。 */}
      {plugins !== null && plugins.length > 0 && visiblePlugins?.length === 0 && (
        <p className="meta" data-testid="plugins-no-match">
          {t('detail.plugin.noMatch')}
        </p>
      )}

      {visiblePlugins !== null && visiblePlugins.length > 0 && (
        <ul className="plugin-list" data-testid="plugin-list">
          {visiblePlugins.map((plugin) => (
            <PluginRow
              key={plugin.name}
              t={t}
              plugin={plugin}
              expanded={expanded === plugin.name}
              onToggle={() => setExpanded((prev) => (prev === plugin.name ? null : plugin.name))}
              check={checkOf(plugin.name)}
              busy={rowBusy(plugin.name)}
              batchChecking={checkingAll}
              policyBusy={policyBusy[plugin.name] ?? false}
              profileBusy={profileBusy}
              queueAvailable={canQueuePluginUpgrade({
                name: plugin.name,
                hasCatalog: Boolean(checkOf(plugin.name).result?.catalog?.versions.length),
                profileBusy,
                policyBusy:
                  (policyBusy[plugin.name] ?? false) ||
                  Object.values(rowBusy(plugin.name)).some(Boolean),
                locked: Boolean(plugin.versionLock),
                operations
              })}
              operationBusy={
                Object.values(rowBusy(plugin.name)).some(Boolean) ||
                activeOperations.some((operation) => operation.name === plugin.name)
              }
              unresolvedQueueIntent={unresolvedQueueIntents.some(
                (intent) => intent.name === plugin.name
              )}
              onVersionLock={() => void toggleVersionLock(plugin)}
              onCheck={() => void runCheck(plugin.name)}
              onSelectVersion={() => {
                const intent = pluginQueueIntents.get(instanceId, plugin.name)
                if (intent)
                  setQueueTarget({
                    name: intent.name,
                    version: intent.version,
                    registry: intent.registry
                  })
                else
                  setVersionTarget({
                    plugin,
                    catalog: checkOf(plugin.name).result?.catalog,
                    queued: profileBusy
                  })
              }}
              onToggleEnabled={(enabled) => void runToggle(plugin.name, enabled)}
              onRemove={() => setRemoveTarget({ name: plugin.name })}
              onOpenLink={openLink}
            />
          ))}
        </ul>
      )}

      {showInstall && (
        <InstallPluginDialog
          t={t}
          instanceId={instanceId}
          onClose={() => setShowInstall(false)}
          onInstallStart={logInstallStart}
          onInstalled={finishInstall}
          onInstallFailed={logInstallFailed}
        />
      )}

      {versionTarget !== null && (
        <PluginVersionDialog
          t={t}
          instanceId={instanceId}
          plugin={versionTarget.plugin}
          catalog={versionTarget.catalog}
          cachedOnly={versionTarget.queued}
          onClose={() => setVersionTarget(null)}
          onSelect={(version, registry) => {
            setVersionTarget(null)
            if (versionTarget.queued)
              setQueueTarget({ name: versionTarget.plugin.name, version, registry })
            else setUpgradeTarget({ name: versionTarget.plugin.name, version, registry })
          }}
        />
      )}

      {queueTarget !== null && (
        <QueueUpgradeConfirmDialog
          key={`${instanceId}:${queueTarget.name}:${queueTarget.version}`}
          t={t}
          instanceId={instanceId}
          name={queueTarget.name}
          version={queueTarget.version}
          registry={queueTarget.registry}
          queueBusy={profileBusy}
          onChanged={refreshOperations}
          onClose={() => setQueueTarget(null)}
          onAccepted={(operation) => {
            logActivity(
              t('detail.plugin.queue.accepted', {
                name: operation.name,
                version: operation.targetVersion ?? queueTarget.version
              })
            )
            refreshOperations()
          }}
        />
      )}

      {upgradeTarget !== null && (
        <UpgradeConfirmDialog
          t={t}
          instanceId={instanceId}
          name={upgradeTarget.name}
          version={upgradeTarget.version}
          initialRegistry={upgradeTarget.registry}
          onClose={() => setUpgradeTarget(null)}
          onConfirm={(registry, securityAcknowledged, compatibilityAcknowledged, operationId) =>
            performUpgrade(
              upgradeTarget.name,
              upgradeTarget.version,
              registry,
              securityAcknowledged,
              compatibilityAcknowledged,
              operationId
            )
          }
        />
      )}

      {removeTarget !== null && (
        <RemovePluginModal
          t={t}
          target={removeTarget}
          onClose={() => setRemoveTarget(null)}
          onConfirm={() => void confirmRemove()}
        />
      )}

      {restartPrompt !== null && (
        <RestartPromptModal
          t={t}
          name={restartPrompt.name}
          onClose={() => setRestartPrompt(null)}
          onConfirm={confirmRestart}
        />
      )}
    </div>
  )
}
