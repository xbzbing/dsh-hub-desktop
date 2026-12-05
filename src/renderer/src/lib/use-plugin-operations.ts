import { useCallback, useEffect, useEffectEvent, useState } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { DshHubBridge } from '@shared/bridge'
import { pluginOperationFeedback } from './plugin-operation-feedback'

/** 已观察到的操作状态，供详情页信息栏展示；不发起额外轮询。 */
export interface PluginOperationsActivity {
  instanceId: string
  operations: PluginOperationSnapshot[]
  error: string | null
  /** Queue commands refresh the existing observer; they do not create another poller. */
  onChanged?: () => void
}

export function isActivePluginOperation(operation: PluginOperationSnapshot): boolean {
  return !['done', 'error', 'cancelled'].includes(operation.phase)
}

export function observePluginOperations(input: {
  query: () => ReturnType<DshHubBridge['plugin']['operations']>
  pending: boolean
  onSnapshot: (operations: PluginOperationSnapshot[]) => void
  onError: (message: string | null) => void
  feedback?: {
    instanceId: string
    onFailure: (operation: PluginOperationSnapshot) => void
  }
  maxPolls?: number
}): () => void {
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let polls = 0
  let progress = ''
  const refresh = async (): Promise<void> => {
    try {
      const result = await input.query()
      if (cancelled) return
      if (!result.ok) {
        input.onError(result.message)
        return
      }
      input.onError(null)
      input.onSnapshot(result.value)
      if (input.feedback) {
        try {
          pluginOperationFeedback.recover(
            input.feedback.instanceId,
            result.value,
            input.feedback.onFailure
          )
        } catch (err) {
          input.onError(err instanceof Error ? err.message : String(err))
        }
      }
      const active = result.value.filter(isActivePluginOperation)
      const nextProgress = active
        .map((operation) => `${operation.operationId}:${operation.phase}`)
        .sort()
        .join('|')
      if (nextProgress !== progress) {
        polls = 0
        progress = nextProgress
      }
      // A paused queue waits for an explicit command, not an unbounded idle timer.
      if (
        (input.pending && !active.some((operation) => operation.phase === 'paused')) ||
        active.some((operation) => operation.phase !== 'paused')
      ) {
        if (++polls >= (input.maxPolls ?? 600)) {
          input.onError('Operation tracking limit reached')
          return
        }
        timer = setTimeout(() => void refresh(), 1000)
      }
    } catch (err) {
      if (!cancelled) input.onError(err instanceof Error ? err.message : String(err))
    }
  }
  void refresh()
  return () => {
    cancelled = true
    if (timer) clearTimeout(timer)
  }
}

/** 挂载补拉恢复后台操作；仅活动操作有界轮询，卸载清理定时器。 */
export function usePluginOperations(
  instanceId: string,
  pending: boolean,
  onFailure?: (operation: PluginOperationSnapshot) => void
): {
  operations: PluginOperationSnapshot[]
  error: string | null
  refresh: () => void
} {
  const [operations, setOperations] = useState<PluginOperationSnapshot[]>([])
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((value) => value + 1), [])
  const reportFailure = useEffectEvent((operation: PluginOperationSnapshot) =>
    onFailure?.(operation)
  )
  const recoverFeedback = onFailure !== undefined
  useEffect(() => {
    const bridge = window.dshHub
    if (typeof bridge?.plugin?.operations !== 'function') return
    return observePluginOperations({
      query: () => bridge.plugin.operations(instanceId),
      pending,
      onSnapshot: setOperations,
      onError: setError,
      feedback: recoverFeedback ? { instanceId, onFailure: reportFailure } : undefined
    })
  }, [instanceId, pending, recoverFeedback, revision])
  return { operations, error, refresh }
}
