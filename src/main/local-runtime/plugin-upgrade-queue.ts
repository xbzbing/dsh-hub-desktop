import type {
  PluginMutationResult,
  PluginOperationSnapshot,
  PluginQueuePauseReason
} from '@shared/contracts'
import { InstanceStoreError } from '../registry/instance-store'
import type {
  PluginOperationControl,
  PluginOperationInput,
  QueuedPluginOperation,
  createPluginOperations
} from './plugin-operations'
import {
  PluginProfileWindowTimeoutError,
  observePluginWriteFailures,
  reservePluginProfile,
  withPluginProfileWindow
} from './plugin-profile-window'
import { isManagedProfileQuarantined } from './plugin-managed-command'
import { pluginMessage } from './plugin-messages'
import {
  PluginQueueConfirmationChangedError,
  PluginUpdateRecoveryError
} from './plugin-update-errors'
export { PluginQueueConfirmationChangedError } from './plugin-update-errors'

interface QueueItem {
  instanceId: string
  input: PluginOperationInput
  operation: QueuedPluginOperation | null
  work(control: PluginOperationControl): Promise<PluginMutationResult>
  /** 每轮队列只对第一个执行项验证依赖树；后续项复用同一结果。 */
  preflight?: (control: PluginOperationControl) => Promise<void>
  /** 连续等待写窗口到期的次数；只用于区分“忙”与真正的执行失败。 */
  attempts?: number
}
interface QueueState {
  profile: string
  reservation: ReturnType<typeof reservePluginProfile>
  items: QueueItem[]
  running: Promise<void> | null
  current: QueueItem | null
  readers: number
  pause: PluginQueuePauseReason | null
  preflightPending: boolean
  recoveryRequired: boolean
  unsubscribe(): void
}

/** 调度与执行数据只在 main 内存存活；回执读取不能恢复 dispatch。 */
export interface PluginUpgradeQueueOptions {
  windowWaitMs?: number
  retryDelayMs?: number
  maxWindowRetries?: number
}

/** 重试间隔属于当前worker生命周期；取消时清理定时器并立即结束等待。 */
function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

export function createPluginUpgradeQueue(
  operations: ReturnType<typeof createPluginOperations>,
  options: PluginUpgradeQueueOptions = {}
) {
  const windowWaitMs = options.windowWaitMs ?? 90_000
  const retryDelayMs = options.retryDelayMs ?? 2_000
  const maxWindowRetries = options.maxWindowRetries ?? 3
  const states = new Map<string, QueueState>()
  const submissions = new Map<
    string,
    { binding: string; result: Promise<PluginOperationSnapshot> }
  >()
  let stopped = false

  function assertOpen(): void {
    if (stopped)
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.shutdown'))
  }
  function stateFor(profile: string): QueueState {
    const existing = states.get(profile)
    if (existing) return existing
    if (states.size >= 100)
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.full'))
    const state: QueueState = {
      profile,
      reservation: reservePluginProfile(profile),
      items: [],
      running: null,
      current: null,
      readers: 0,
      pause: null,
      preflightPending: true,
      recoveryRequired: false,
      unsubscribe: () => undefined
    }
    state.unsubscribe = observePluginWriteFailures(profile, (failure) => {
      state.recoveryRequired = failure.recoveryRequired
      state.pause = failure.quarantined
        ? { code: 'quarantined', message: pluginMessage('main.plugin.operation.quarantined') }
        : { code: 'failure', message: pluginMessage('main.plugin.queue.failed') }
      void refresh(state).catch(() => undefined)
    })
    states.set(profile, state)
    return state
  }
  function prune(state: QueueState): void {
    state.items = state.items.filter(
      (item) => !item.operation || ['queued', 'paused'].includes(item.operation.snapshot.phase)
    )
    if (!state.running && !state.current && !state.items.length && !state.readers) {
      state.reservation.release()
      state.unsubscribe()
      states.delete(state.profile)
    }
  }
  async function refresh(state: QueueState): Promise<void> {
    prune(state)
    await Promise.all(
      state.items.map((item, index) => item.operation?.update(index + 1, state.pause))
    )
  }
  async function pump(state: QueueState): Promise<void> {
    if (state.running || stopped || state.pause) return
    prune(state)
    const item = state.items[0]
    if (!item?.operation) return
    const task = (async () => {
      let retryIn: number | null = null
      try {
        await withPluginProfileWindow(
          state.profile,
          state.reservation.token,
          item.operation!.signal,
          async () => {
            assertOpen()
            if (state.pause) {
              return
            }
            // 只有拿到写窗口才算开始执行；等待期间保持 queued 与原有队列位置。
            if (state.items[0] === item) state.items.shift()
            state.current = item
            await refresh(state)
            const preflightPending = state.preflightPending
            return item.operation!.execute(async (control) => {
              if (preflightPending) {
                await item.preflight?.(control)
                state.preflightPending = false
              }
              return item.work(control)
            })
          },
          { mutates: true },
          windowWaitMs
        )
      } catch (error) {
        // 写窗口被其它窗口占满只是暂时状态：保持排队并稍后重试，不冒充执行失败。
        if (
          error instanceof PluginProfileWindowTimeoutError &&
          item.operation!.snapshot.phase === 'queued' &&
          !state.pause
        ) {
          item.attempts = (item.attempts ?? 0) + 1
          if (item.attempts <= maxWindowRetries) retryIn = retryDelayMs
          else
            state.pause = {
              code: 'failure',
              message: pluginMessage('main.plugin.queue.waitTimeout')
            }
        } else if (item.operation!.snapshot.phase !== 'cancelled') {
          state.recoveryRequired = error instanceof PluginUpdateRecoveryError
          state.pause = isManagedProfileQuarantined(state.profile)
            ? { code: 'quarantined', message: pluginMessage('main.plugin.operation.quarantined') }
            : error instanceof PluginQueueConfirmationChangedError
              ? {
                  code: 'confirmation-changed',
                  message: pluginMessage('main.plugin.queue.changed')
                }
              : { code: 'failure', message: pluginMessage('main.plugin.queue.failed') }
          await item.operation!.recordReason(state.pause).catch(() => undefined)
          if (['queued', 'paused'].includes(item.operation!.snapshot.phase))
            state.items.unshift(item)
        }
      } finally {
        state.current = null
        try {
          await refresh(state)
        } catch {
          state.pause = { code: 'failure', message: pluginMessage('main.plugin.queue.failed') }
        }
        if (retryIn !== null && !stopped && !state.pause)
          await waitForRetry(retryIn, item.operation!.signal)
        state.running = null
        if (!stopped && !state.pause) void pump(state)
        prune(state)
      }
    })()
    state.running = task
    await task
  }

  return {
    assertOpen,
    async withPreview<T>(profile: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
      assertOpen()
      const state = stateFor(profile)
      state.readers++
      try {
        return await withPluginProfileWindow(
          profile,
          state.reservation.token,
          signal,
          async () => {
            assertOpen()
            return work()
          },
          { mutates: false }
        )
      } finally {
        state.readers--
        prune(state)
      }
    },
    async enqueue(
      instanceId: string,
      profile: string,
      input: PluginOperationInput & { operationId: string },
      work: QueueItem['work'],
      preflight?: QueueItem['preflight']
    ): Promise<PluginOperationSnapshot> {
      assertOpen()
      const binding = JSON.stringify({ instanceId, profile, ...input })
      const submitted = submissions.get(input.operationId)
      if (submitted) {
        if (submitted.binding !== binding)
          throw new InstanceStoreError(
            'invalid-input',
            pluginMessage('main.plugin.operation.targetConflict')
          )
        return submitted.result
      }
      const task = (async () => {
        const replay = await operations.replayQueued(instanceId, profile, input)
        if (replay) return replay
        assertOpen()
        const live = stateFor(profile)
        live.items = live.items.filter(
          (item) => !item.operation || ['queued', 'paused'].includes(item.operation.snapshot.phase)
        )
        if (live.items.length + (live.current ? 1 : 0) >= 20)
          throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.full'))
        if (
          [...live.items, ...(live.current ? [live.current] : [])].some(
            (item) => item.input.name === input.name
          )
        )
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.queue.duplicate')
          )
        if (live.items.length === 0 && !live.current) live.preflightPending = true
        const item: QueueItem = { instanceId, input, operation: null, work, preflight }
        live.items.push(item)
        try {
          item.operation = await operations.createQueued(instanceId, profile, input)
        } catch (error) {
          live.items = live.items.filter((row) => row !== item)
          // 参数错误（重复标识、目标冲突）是调用方问题；持久化或归属冲突说明状态不可信，仍须暂停。
          if (!(error instanceof InstanceStoreError && error.code === 'invalid-input'))
            live.pause = { code: 'failure', message: pluginMessage('main.plugin.queue.failed') }
          await refresh(live).catch(() => undefined)
          prune(live)
          throw error
        }
        try {
          if (stopped) {
            await operations.cancel(instanceId, input.operationId)
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.queue.shutdown')
            )
          }
          await refresh(live)
          const accepted = structuredClone(item.operation.snapshot)
          queueMicrotask(() => {
            void pump(live)
          })
          return accepted
        } catch (error) {
          live.items = live.items.filter((row) => row !== item)
          await operations.cancel(instanceId, input.operationId).catch(() => undefined)
          live.pause = { code: 'failure', message: pluginMessage('main.plugin.queue.failed') }
          await refresh(live).catch(() => undefined)
          prune(live)
          throw error
        }
      })()
      submissions.set(input.operationId, { binding, result: task })
      try {
        return await task
      } finally {
        submissions.delete(input.operationId)
      }
    },
    async cancel(instanceId: string, operationId: string): Promise<{ cancelled: boolean }> {
      const result = await operations.cancel(instanceId, operationId)
      for (const state of states.values()) {
        await refresh(state)
        if (!stopped && !state.pause) void pump(state)
      }
      return result
    },
    async resume(profile: string): Promise<void> {
      assertOpen()
      const state = states.get(profile)
      if (!state) return
      if (
        isManagedProfileQuarantined(profile) ||
        state.pause?.code === 'quarantined' ||
        state.recoveryRequired
      )
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.queue.resumeRejected')
        )
      state.pause = null
      state.preflightPending = true
      for (const item of state.items) item.attempts = 0
      await refresh(state)
      queueMicrotask(() => {
        void pump(state)
      })
    },
    async stop(): Promise<void> {
      stopped = true
      const outcomes = await Promise.allSettled(
        [...states.values()].map(async (state) => {
          state.pause = { code: 'shutdown', message: pluginMessage('main.plugin.queue.shutdown') }
          try {
            const cancellations = await Promise.allSettled(
              state.items.map((item) =>
                item.operation
                  ? operations.cancel(item.instanceId, item.operation.snapshot.operationId)
                  : Promise.resolve()
              )
            )
            if (state.current?.operation?.snapshot.canCancel)
              await operations.cancel(
                state.current.instanceId,
                state.current.operation.snapshot.operationId
              )
            const failed = cancellations.find((outcome) => outcome.status === 'rejected')
            if (failed?.status === 'rejected') throw failed.reason
          } finally {
            prune(state)
          }
        })
      )
      const failed = outcomes.find((outcome) => outcome.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    },
    async drain(): Promise<void> {
      for (;;) {
        const running = [...states.values()]
          .map((state) => state.running)
          .filter((task) => task !== null)
        if (!running.length) break
        await Promise.all(running)
      }
      await operations.drain()
    }
  }
}
