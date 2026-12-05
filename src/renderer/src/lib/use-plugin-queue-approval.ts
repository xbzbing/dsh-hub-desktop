import { useEffect, useRef, useState } from 'react'
import type {
  PluginOperationSnapshot,
  PluginRegistryOption,
  PluginUpgradeQueueApproval
} from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { pluginQueueIntents } from './plugin-queue-intents'
import { queueApprovalCanSubmit } from './plugin-upgrade-queue-ui'

export interface PluginQueueApprovalInput {
  t: Translator
  instanceId: string
  name: string
  version: string
  registry: PluginRegistryOption
  onClose: () => void
  onAccepted: (operation: PluginOperationSnapshot) => void
  onChanged?: () => void
}

/** Bind preview, acknowledgement and uncertain submission recovery to one exact intent. */
export function usePluginQueueApproval(props: PluginQueueApprovalInput) {
  const { t, instanceId, name, version, onClose, onAccepted } = props
  const [retainedIntent] = useState(() => pluginQueueIntents.get(instanceId, name))
  const [registry, setRegistry] = useState(retainedIntent?.registry ?? props.registry)
  const [approval, setApproval] = useState<PluginUpgradeQueueApproval | null>(null)
  const [loading, setLoading] = useState(!retainedIntent)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [securityAccepted, setSecurityAccepted] = useState(false)
  const [compatibilityAccepted, setCompatibilityAccepted] = useState(false)
  const [revision, setRevision] = useState(0)
  const [uncertain, setUncertain] = useState(Boolean(retainedIntent))
  const operationId = useRef(retainedIntent?.input.operationId ?? crypto.randomUUID())
  const previewRequest = useRef<string | null>(null)
  const lifecycle = useRef({ alive: true })

  useEffect(() => {
    const scope = { alive: true }
    lifecycle.current = scope
    if (retainedIntent && revision === 0)
      return () => {
        scope.alive = false
      }
    let stale = false
    const requestId = crypto.randomUUID()
    operationId.current = crypto.randomUUID()
    previewRequest.current = requestId
    setLoading(true)
    setApproval(null)
    setError(null)
    setSecurityAccepted(false)
    setCompatibilityAccepted(false)
    void window.dshHub.plugin
      .previewUpgradeQueueApproval(instanceId, name, version, { registry, requestId })
      .then((result) => {
        if (stale) return
        previewRequest.current = null
        setLoading(false)
        if (result.ok) setApproval(result.value)
        else setError(result.message)
      })
      .catch((err: unknown) => {
        if (stale) return
        previewRequest.current = null
        setLoading(false)
        setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      scope.alive = false
      stale = true
      if (previewRequest.current === requestId) {
        previewRequest.current = null
        void window.dshHub.plugin.cancelOperation(instanceId, requestId).catch(() => {})
      }
    }
  }, [instanceId, name, version, registry, revision, retainedIntent])

  const submit = async (): Promise<void> => {
    if (
      !approval ||
      uncertain ||
      submitting ||
      loading ||
      !queueApprovalCanSubmit(approval, securityAccepted, compatibilityAccepted)
    )
      return
    const input = {
      approvalId: approval.approvalId,
      operationId: operationId.current,
      securityAcknowledged: securityAccepted,
      compatibilityAcknowledged: compatibilityAccepted
    }
    if (
      !pluginQueueIntents.reserve({ instanceId, name, version, registry, input, state: 'pending' })
    ) {
      setError(t('detail.plugin.queue.intentLimit'))
      return
    }
    setSubmitting(true)
    setError(null)
    const scope = lifecycle.current
    let accepted = false
    try {
      const result = await window.dshHub.plugin.enqueueUpgrade(instanceId, input)
      if (!result.ok) {
        pluginQueueIntents.release(instanceId, name)
        if (scope.alive) {
          setError(result.message)
          setApproval(null)
        }
        return
      }
      pluginQueueIntents.update(instanceId, name, 'accepted')
      accepted = true
      if (scope.alive) {
        onAccepted(result.value)
        onClose()
      }
    } catch (err) {
      // Preserve the intent ID: an uncertain response must not submit a second upgrade.
      if (!accepted) pluginQueueIntents.update(instanceId, name, 'unknown')
      if (scope.alive) {
        if (!accepted) setUncertain(true)
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (scope.alive) {
        setSubmitting(false)
        props.onChanged?.()
      }
    }
  }
  const invalidateApproval = (): void => {
    setApproval(null)
    setSecurityAccepted(false)
    setCompatibilityAccepted(false)
    setError(null)
    setLoading(true)
  }
  const refreshApproval = (): void => {
    if (submitting || uncertain) return
    invalidateApproval()
    setRevision((value) => value + 1)
  }
  const changeRegistry = (next: PluginRegistryOption): void => {
    if (submitting || uncertain || next === registry) return
    invalidateApproval()
    setRegistry(next)
  }
  const verifySubmission = async (): Promise<void> => {
    if (!uncertain || submitting) return
    setSubmitting(true)
    const scope = lifecycle.current
    try {
      const result = await window.dshHub.plugin.operations(instanceId)
      const receipt = result.ok
        ? result.value.find((item) => item.operationId === operationId.current)
        : undefined
      if (!receipt) {
        if (scope.alive) setError(result.ok ? t('detail.plugin.queue.uncertain') : result.message)
        return
      }
      pluginQueueIntents.release(instanceId, name)
      if (!scope.alive) return
      setUncertain(false)
      if (receipt.phase === 'error' || receipt.phase === 'cancelled') {
        setApproval(null)
        setError(receipt.error ?? t(`detail.plugin.operation.${receipt.phase}`))
        return
      }
      onAccepted(receipt)
      onClose()
    } catch (err) {
      if (scope.alive) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (scope.alive) {
        setSubmitting(false)
        props.onChanged?.()
      }
    }
  }
  return {
    registry,
    approval,
    loading,
    submitting,
    error,
    securityAccepted,
    compatibilityAccepted,
    uncertain,
    refreshApproval,
    changeRegistry,
    submit,
    verifySubmission,
    acceptSecurity: (accepted: boolean): void => {
      if (!submitting && !uncertain) setSecurityAccepted(accepted)
    },
    acceptCompatibility: (accepted: boolean): void => {
      if (!submitting && !uncertain) setCompatibilityAccepted(accepted)
    }
  }
}
