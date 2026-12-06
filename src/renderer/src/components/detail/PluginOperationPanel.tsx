import { useState, type ReactNode } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { isActivePluginOperation } from '../../lib/use-plugin-operations'

/** 所有阶段来自主进程，不推算百分比；取消请求不等于取消完成。 */
export default function PluginOperationPanel(props: {
  t: Translator
  instanceId: string
  operation: PluginOperationSnapshot | null
  operationId: string
  error?: string | null
  onChanged?: () => void
  /** 弹窗保留阶段，信息栏仅显示摘要，卡头只显示操作控制。 */
  presentation?: 'detail' | 'compact' | 'logbar' | 'control'
  readOnly?: boolean
}): ReactNode {
  const { t, instanceId, operation, operationId, presentation = 'detail' } = props
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const cancel = async (): Promise<void> => {
    if (!operation?.canCancel || cancelling) return
    setCancelling(true)
    setCancelError(null)
    try {
      const result = await window.dshHub.plugin.cancelOperation(instanceId, operationId)
      if (!result.ok) setCancelError(result.message)
      else if (!result.value.cancelled) setCancelError(t('detail.plugin.operation.cancelRejected'))
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : String(err))
    } finally {
      setCancelling(false)
      props.onChanged?.()
    }
  }
  const phase = operation
    ? t(`detail.plugin.operation.${operation.phase}`)
    : t('detail.plugin.operation.waiting')
  const summary = operation
    ? [
        operation.targetVersion ? `${operation.name}@${operation.targetVersion}` : operation.name,
        phase,
        operation.detail
      ]
        .filter(Boolean)
        .join(' · ')
    : phase
  const queryError = props.error
    ? t('detail.plugin.operation.queryFailed', { msg: props.error })
    : null
  const statusError = cancelError ?? queryError
  const logbarText = statusError ?? summary
  const cancelButton =
    !props.readOnly && operation && isActivePluginOperation(operation) && operation.canCancel ? (
      <button
        className="btn btn-secondary btn-sm"
        disabled={cancelling}
        onClick={() => void cancel()}
        data-testid="plugin-operation-cancel"
        title={operation.name}
      >
        {t(cancelling ? 'detail.plugin.operation.cancelling' : 'detail.plugin.operation.cancel')}
      </button>
    ) : null
  if (presentation === 'control')
    return (
      <div className="plugin-operation-control" data-testid="plugin-operation-control">
        {cancelButton}
        {cancelError && (
          <span className="meta err-text" role="alert">
            {cancelError}
          </span>
        )}
      </div>
    )
  return (
    <div
      className={
        presentation === 'detail'
          ? 'plugin-operation note mt12'
          : presentation === 'compact'
            ? 'plugin-operation-status'
            : 'plugin-operation-logbar'
      }
      role="status"
      data-testid="plugin-operation-panel"
      data-operation-name={operation?.name}
      data-operation-version={operation?.targetVersion ?? undefined}
      data-operation-phase={operation?.phase}
      data-queue-position={operation?.queuePosition ?? undefined}
    >
      <div className="plugin-operation-body">
        <strong
          title={presentation === 'logbar' ? logbarText : undefined}
          className={presentation === 'logbar' && statusError ? 'err-text' : undefined}
        >
          {presentation === 'logbar' ? logbarText : phase}
        </strong>
        {presentation === 'detail' && operation && (
          <span className="meta">
            {operation.name}
            {operation.targetVersion ? ` → ${operation.targetVersion}` : ''}
          </span>
        )}
        {presentation === 'detail' && <span className="meta num">{operationId}</span>}
        {presentation === 'detail' && operation?.detail && (
          <span className="meta">{operation.detail}</span>
        )}
        {presentation === 'detail' && operation?.queuePosition != null && (
          <span className="meta num">
            {t('detail.plugin.queue.position', {
              position: operation.queuePosition,
              name: operation.name,
              version: operation.targetVersion ?? '—'
            })}
          </span>
        )}
        {presentation === 'detail' && operation?.pauseReason && (
          <span className="meta err-text" data-testid="plugin-queue-pause-reason">
            {operation.pauseReason.message}
            {operation.pauseReason.code === 'confirmation-changed' &&
              ` ${t('detail.plugin.queue.reconfirm')}`}
            {operation.pauseReason.code === 'quarantined' &&
              ` ${t('detail.plugin.queue.quarantined')}`}
          </span>
        )}
        {presentation === 'detail' && operation?.error && (
          <span className="meta err-text">{operation.error}</span>
        )}
        {presentation !== 'logbar' && queryError && (
          <span className="meta err-text">{queryError}</span>
        )}
        {presentation !== 'logbar' && cancelError && (
          <span className="meta err-text">{cancelError}</span>
        )}
      </div>
      {cancelButton}
    </div>
  )
}
