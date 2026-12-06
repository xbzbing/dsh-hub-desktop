import { useState, type ReactNode } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { pluginQueuePresentation } from '../../lib/plugin-upgrade-queue-ui'
import { Modal } from '../Modal'
import PluginOperationPanel from './PluginOperationPanel'
import PluginUpgradeQueueControls from './PluginUpgradeQueueControls'

/** 卡头承接队列交互；状态沿用插件卡的观察结果，不发起独立轮询。 */
export default function PluginQueueToolbar(props: {
  t: Translator
  instanceId: string
  operations: PluginOperationSnapshot[]
  error: string | null
  onChanged?: () => void
}): ReactNode {
  const { t, instanceId, operations, error, onChanged } = props
  const queue = pluginQueuePresentation(operations)
  const [showQueue, setShowQueue] = useState(false)
  if (queue.ordered.length === 0 && !showQueue) return null
  return (
    <>
      <div className="plugin-queue-toolbar" data-testid="plugin-queue-toolbar">
        <button
          className="btn btn-secondary btn-sm"
          data-testid="plugin-queue-open"
          onClick={() => {
            onChanged?.()
            setShowQueue(true)
          }}
        >
          {t('detail.plugin.queue.toolbar', { count: queue.ordered.length })}
        </button>
        {queue.waiting.length > 0 && (
          <span className="meta plugin-queue-summary" data-testid="plugin-queue-summary">
            {t('detail.plugin.queue.count', { count: queue.waiting.length })}
            {queue.paused.length > 0 && ` · ${t('detail.plugin.queue.paused')}`}
          </span>
        )}
        {queue.primary && (
          <PluginOperationPanel
            key={queue.primary.operationId}
            t={t}
            instanceId={instanceId}
            operation={queue.primary}
            operationId={queue.primary.operationId}
            presentation="control"
            onChanged={onChanged}
          />
        )}
      </div>
      {showQueue && (
        <Modal
          title={t('detail.plugin.queue.managerTitle')}
          closeLabel={t('common.close')}
          onClose={() => setShowQueue(false)}
          testId="plugin-queue-dialog"
        >
          {error && (
            <p className="meta err-text" role="alert">
              {error}
            </p>
          )}
          <PluginUpgradeQueueControls
            t={t}
            instanceId={instanceId}
            operations={operations}
            onChanged={onChanged}
          />
          {queue.ordered.length === 0 && <p className="meta">{t('detail.plugin.queue.empty')}</p>}
          {queue.ordered.map((item) => (
            <PluginOperationPanel
              key={item.operationId}
              t={t}
              instanceId={instanceId}
              operation={item}
              operationId={item.operationId}
              onChanged={onChanged}
            />
          ))}
        </Modal>
      )}
    </>
  )
}
