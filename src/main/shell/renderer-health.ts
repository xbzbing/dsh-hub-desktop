/**
 * 内嵌工作区页面的健康监测。
 *
 * 页面无响应由两类信号共同判断：
 * 1. Chromium 的 `unresponsive` / `responsive` 事件；阈值由内核决定，可能晚于实际卡顿；
 * 2. 对当前可见视图的常量探针：按固定间隔执行 `0`，超时未返回计一次 miss。
 *
 * 连续 miss 达到阈值即视为挂起，并在同一轮挂起中最多抓取一次外部进程样本。
 *
 * 约束：
 * - 探针只执行常量表达式，不读取页面数据；
 * - 隐藏、销毁或已退出的视图不参与心跳；
 * - 日志只含实例、进程、时长与原因，不含 URL、Cookie、页面内容或异常消息；
 * - 恢复后重新计数，下一次挂起仍可抓样本。
 */

export type RendererHealthEvent = 'unresponsive' | 'responsive' | 'render-process-gone'

/** 监测对象：由调用方把 Electron WebContents 适配成这组最小能力。 */
export interface RendererHealthTarget {
  /** 执行常量探针；正常返回即视为页面仍能执行脚本。 */
  probe(): Promise<unknown>
  isDestroyed(): boolean
  /** OS 进程号；不可用时返回 null。 */
  processId(): number | null
  on(event: RendererHealthEvent, listener: (...args: unknown[]) => void): void
  off?(event: RendererHealthEvent, listener: (...args: unknown[]) => void): void
}

export interface RendererHealthOptions {
  log: (line: string) => void
  warn: (line: string) => void
  /** 进程 CPU/内存描述；不提供时只记录 pid。 */
  describeProcess?: (pid: number | null) => string
  /** 挂起时抓取外部样本；每个挂起轮次最多调用一次。 */
  captureSample?: (pid: number, instanceId: string) => void
  now?: () => number
  heartbeatMs?: number
  probeTimeoutMs?: number
  missesBeforeHang?: number
}

export interface RendererHealth {
  register(instanceId: string, target: RendererHealthTarget): void
  unregister(instanceId: string): void
  /** 只有可见的活动视图参与心跳；隐藏时停止定时器。 */
  setVisible(instanceId: string, visible: boolean): void
  clearTarget(): void
  dispose(): void
}

type EpisodeSource = 'event' | 'heartbeat'

interface Episode {
  startedAt: number
  source: EpisodeSource
  pid: number | null
  sampled: boolean
}

interface Entry {
  target: RendererHealthTarget
  listeners: Array<[RendererHealthEvent, (...args: unknown[]) => void]>
  misses: number
  pending: boolean
  episode: Episode | null
  destroyed: boolean
}

const DEFAULT_HEARTBEAT_MS = 2_000
const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_MISSES_BEFORE_HANG = 2

/** 只记录错误的机器可读标识，避免异常消息带回 URL 或页面内容。 */
function errorCode(error: unknown): string {
  if (error === null || typeof error !== 'object') return 'unknown'
  const record = error as Record<string, unknown>
  if (typeof record.code === 'string' || typeof record.code === 'number') {
    return String(record.code)
  }
  return typeof record.name === 'string' ? record.name : 'unknown'
}

function readField(details: unknown, key: string): unknown {
  return details !== null && typeof details === 'object'
    ? (details as Record<string, unknown>)[key]
    : undefined
}

function renderGoneDetails(details: unknown): { reason: string; exitCode: string } {
  const reason = readField(details, 'reason')
  const exitCode = readField(details, 'exitCode')
  return {
    reason: typeof reason === 'string' ? reason : 'unknown',
    exitCode: typeof exitCode === 'number' ? String(exitCode) : 'unknown'
  }
}

/** 把 app 级 `child-process-gone` 的详情格式化为单行日志。 */
export function formatChildProcessGone(details: unknown): string {
  const type = readField(details, 'type')
  const reason = readField(details, 'reason')
  const exitCode = readField(details, 'exitCode')
  const serviceName = readField(details, 'serviceName')
  const service =
    typeof serviceName === 'string' && serviceName !== '' ? ` service=${serviceName}` : ''
  return `child-process-gone type=${typeof type === 'string' ? type : 'unknown'} reason=${
    typeof reason === 'string' ? reason : 'unknown'
  } exitCode=${typeof exitCode === 'number' ? String(exitCode) : 'unknown'}${service}`
}

export function createRendererHealth(options: RendererHealthOptions): RendererHealth {
  const now = options.now ?? (() => Date.now())
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const missesBeforeHang = Math.max(1, options.missesBeforeHang ?? DEFAULT_MISSES_BEFORE_HANG)
  const describe =
    options.describeProcess ??
    ((pid: number | null) => (pid === null ? 'pid=unknown' : `pid=${pid}`))

  const entries = new Map<string, Entry>()
  let activeId: string | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  function startTimer(): void {
    if (timer !== null) return
    timer = setInterval(tick, heartbeatMs)
    timer.unref?.()
  }

  function stopTimer(): void {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  function clearTarget(): void {
    activeId = null
    stopTimer()
  }

  function captureOnce(instanceId: string, entry: Entry): void {
    const episode = entry.episode
    if (episode === null || episode.sampled || options.captureSample === undefined) return
    if (episode.pid === null) return
    episode.sampled = true
    try {
      options.captureSample(episode.pid, instanceId)
    } catch (error) {
      options.warn(`sample-failed instance=${instanceId} code=${errorCode(error)}`)
    }
  }

  function beginEpisode(instanceId: string, entry: Entry, source: EpisodeSource): void {
    if (entry.episode !== null) return
    const pid = entry.target.processId()
    entry.episode = { startedAt: now(), source, pid, sampled: false }
    options.warn(`hang-suspected instance=${instanceId} source=${source} ${describe(pid)}`)
    captureOnce(instanceId, entry)
  }

  function endEpisode(instanceId: string, entry: Entry, reason: string): void {
    const episode = entry.episode
    if (episode === null) return
    entry.episode = null
    entry.misses = 0
    const durationMs = Math.max(0, now() - episode.startedAt)
    options.log(
      `recovered instance=${instanceId} reason=${reason} source=${episode.source} durationMs=${durationMs} ${describe(
        episode.pid
      )}`
    )
  }

  function recordMiss(instanceId: string, entry: Entry): void {
    entry.misses += 1
    options.warn(
      `heartbeat-timeout instance=${instanceId} misses=${entry.misses} ${describe(
        entry.target.processId()
      )}`
    )
    if (entry.misses >= missesBeforeHang) beginEpisode(instanceId, entry, 'heartbeat')
  }

  function recordHit(instanceId: string, entry: Entry): void {
    entry.misses = 0
    if (entry.episode !== null) endEpisode(instanceId, entry, 'heartbeat')
  }

  function tick(): void {
    if (activeId === null) {
      stopTimer()
      return
    }
    const instanceId = activeId
    const entry = entries.get(instanceId)
    if (!entry || entry.destroyed || entry.target.isDestroyed()) {
      clearTarget()
      return
    }
    if (entry.pending) return

    entry.pending = true
    let settled = false
    const finish = (result: 'hit' | 'miss'): void => {
      if (settled) return
      settled = true
      entry.pending = false
      // 探针返回前可能已切换或关闭视图；迟到结果只作废自己。
      if (entries.get(instanceId) !== entry || activeId !== instanceId) return
      if (result === 'hit') recordHit(instanceId, entry)
      else recordMiss(instanceId, entry)
    }

    const timeout = setTimeout(() => finish('miss'), probeTimeoutMs)
    timeout.unref?.()

    let probe: Promise<unknown>
    try {
      probe = entry.target.probe()
    } catch (error) {
      clearTimeout(timeout)
      entry.pending = false
      // 导航/重载会让执行上下文失效；只有已处于挂起轮次时才值得记录。
      if (entry.episode !== null) {
        options.warn(`probe-failed instance=${instanceId} code=${errorCode(error)}`)
      }
      return
    }

    void probe.then(
      () => {
        clearTimeout(timeout)
        finish('hit')
      },
      (error: unknown) => {
        clearTimeout(timeout)
        if (settled) return
        settled = true
        entry.pending = false
        // 页面销毁/导航打断探针不算挂起，只有超时和连续未响应才计数。
        if (entry.destroyed || entry.target.isDestroyed()) return
        if (entry.episode !== null) {
          options.warn(`probe-failed instance=${instanceId} code=${errorCode(error)}`)
        }
      }
    )
  }

  function register(instanceId: string, target: RendererHealthTarget): void {
    unregister(instanceId)
    const entry: Entry = {
      target,
      listeners: [],
      misses: 0,
      pending: false,
      episode: null,
      destroyed: false
    }

    const onUnresponsive = (): void => {
      if (entry.destroyed) return
      options.warn(`unresponsive instance=${instanceId} ${describe(target.processId())}`)
      beginEpisode(instanceId, entry, 'event')
    }
    const onResponsive = (): void => {
      if (!entry.destroyed) endEpisode(instanceId, entry, 'responsive')
    }
    const onRenderGone = (...args: unknown[]): void => {
      entry.destroyed = true
      const details = renderGoneDetails(args[1])
      endEpisode(instanceId, entry, 'render-gone')
      options.warn(
        `render-process-gone instance=${instanceId} reason=${details.reason} exitCode=${details.exitCode} ${describe(
          target.processId()
        )}`
      )
      if (activeId === instanceId) clearTarget()
    }

    const listeners: Array<[RendererHealthEvent, (...args: unknown[]) => void]> = [
      ['unresponsive', onUnresponsive],
      ['responsive', onResponsive],
      ['render-process-gone', onRenderGone]
    ]
    for (const [event, listener] of listeners) {
      target.on(event, listener)
      entry.listeners.push([event, listener])
    }
    entries.set(instanceId, entry)
  }

  function unregister(instanceId: string): void {
    const entry = entries.get(instanceId)
    if (!entry) return
    entry.destroyed = true
    for (const [event, listener] of entry.listeners) entry.target.off?.(event, listener)
    entries.delete(instanceId)
    if (activeId === instanceId) clearTarget()
  }

  function setVisible(instanceId: string, visible: boolean): void {
    if (visible) {
      if (!entries.has(instanceId)) return
      activeId = instanceId
      startTimer()
      return
    }
    if (activeId === instanceId) clearTarget()
  }

  function dispose(): void {
    for (const instanceId of [...entries.keys()]) unregister(instanceId)
    clearTarget()
  }

  return { register, unregister, setVisible, clearTarget, dispose }
}
