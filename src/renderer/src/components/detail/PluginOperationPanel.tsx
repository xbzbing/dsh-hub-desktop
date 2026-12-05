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
  /** 确认弹窗只显示阶段与取消入口，完整操作记录留在插件卡。 */
  compact?: boolean
}): ReactNode {
  const { t, instanceId, operation, operationId, compact = false } = props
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
    }
  }
  return (
    <div
      className={compact ? 'plugin-operation-status' : 'plugin-operation note mt12'}
      role="status"
      data-testid="plugin-operation-panel"
    >
      <div className="plugin-operation-body">
        <strong>
          {operation
            ? t(`detail.plugin.operation.${operation.phase}`)
            : t('detail.plugin.operation.waiting')}
        </strong>
        {!compact && operation && (
          <span className="meta">
            {operation.name}
            {operation.targetVersion ? ` → ${operation.targetVersion}` : ''}
          </span>
        )}
        {!compact && <span className="meta num">{operationId}</span>}
        {!compact && operation?.detail && <span className="meta">{operation.detail}</span>}
        {!compact && operation?.error && <span className="meta err-text">{operation.error}</span>}
        {props.error && (
          <span className="meta err-text">
            {t('detail.plugin.operation.queryFailed', { msg: props.error })}
          </span>
        )}
        {cancelError && <span className="meta err-text">{cancelError}</span>}
      </div>
      {operation && isActivePluginOperation(operation) && operation.canCancel && (
        <button
          className="btn btn-secondary btn-sm"
          disabled={cancelling}
          onClick={() => void cancel()}
          data-testid="plugin-operation-cancel"
        >
          {t(cancelling ? 'detail.plugin.operation.cancelling' : 'detail.plugin.operation.cancel')}
        </button>
      )}
    </div>
  )
}
