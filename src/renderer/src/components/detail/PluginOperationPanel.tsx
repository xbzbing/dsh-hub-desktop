import { useState, type ReactNode } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { Icon } from '../../lib/icons'
import { isActivePluginOperation } from '../../lib/use-plugin-operations'

/** 所有阶段来自主进程，不推算百分比；取消请求不等于取消完成。 */
export default function PluginOperationPanel(props: {
  t: Translator
  instanceId: string
  operation: PluginOperationSnapshot | null
  operationId: string
  error?: string | null
  onChanged?: () => void
  /** 弹窗保留阶段，信息栏仅显示摘要，队列条目按执行顺序展示。 */
  presentation?: 'detail' | 'compact' | 'logbar' | 'queue'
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
  if (presentation === 'queue') {
    return (
      <div
        className="plugin-operation plugin-queue-item"
        data-testid="plugin-operation-panel"
        data-operation-name={operation?.name}
        data-operation-version={operation?.targetVersion ?? undefined}
        data-operation-phase={operation?.phase}
        data-queue-position={operation?.queuePosition ?? undefined}
      >
        <div className="plugin-queue-item-main">
          <div className="plugin-queue-item-head">
            <strong className="plugin-queue-item-name">{operation?.name ?? phase}</strong>
            {operation?.targetVersion && (
              <span className="plugin-queue-item-version num">
                {`→ ${operation.targetVersion}`}
              </span>
            )}
            <span className="queue-chip" data-phase={operation?.phase ?? 'waiting'}>
              {phase}
            </span>
          </div>
          {/* 队列级失败已在摘要说明，条目只保留该对象自身的暂停原因。 */}
          {operation?.pauseReason && operation.pauseReason.code !== 'failure' && (
            <p className="plugin-queue-item-reason" data-testid="plugin-queue-pause-reason">
              <Icon name="alert" size={13} />
              <span>
                {operation.pauseReason.message}
                {operation.pauseReason.code === 'confirmation-changed' &&
                  ` ${t('detail.plugin.queue.reconfirm')}`}
                {operation.pauseReason.code === 'quarantined' &&
                  ` ${t('detail.plugin.queue.quarantined')}`}
              </span>
            </p>
          )}
          {operation?.error && (
            <p className="plugin-queue-item-reason">
              <Icon name="alert" size={13} />
              <span>{operation.error}</span>
            </p>
          )}
          {operation?.detail && <p className="plugin-queue-item-detail">{operation.detail}</p>}
          {statusError && (
            <p className="plugin-queue-item-reason" role="alert">
              <Icon name="alert" size={13} />
              <span>{statusError}</span>
            </p>
          )}
          <details className="plugin-queue-item-tech" data-testid="plugin-queue-technical">
            <summary>{t('detail.plugin.queue.technical')}</summary>
            <dl>
              {operation?.queuePosition != null && (
                <>
                  <dt>{t('detail.plugin.queue.positionLabel')}</dt>
                  <dd>
                    {t('detail.plugin.queue.positionShort', {
                      position: operation.queuePosition
                    })}
                  </dd>
                </>
              )}
              <dt>{t('detail.plugin.queue.operationId')}</dt>
              <dd className="num">{operationId}</dd>
            </dl>
          </details>
        </div>
        {cancelButton && <div className="plugin-queue-item-actions">{cancelButton}</div>}
      </div>
    )
  }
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
