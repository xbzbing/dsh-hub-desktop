import { useState, type ReactNode } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { pluginQueuePresentation } from '../../lib/plugin-upgrade-queue-ui'
import { Modal } from '../Modal'
import PluginOperationPanel from './PluginOperationPanel'
import PluginUpgradeQueueControls from './PluginUpgradeQueueControls'

/** 卡头承接队列入口；弹窗按执行顺序展开队列，状态与操作仍来自同一快照。 */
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
      </div>
      {showQueue && (
        <Modal
          title={t('detail.plugin.queue.managerTitle')}
          closeLabel={t('common.close')}
          onClose={() => setShowQueue(false)}
          className="modal-plugin queue-modal"
          testId="plugin-queue-dialog"
          footer={
            <>
              <span className="meta queue-foot-hint">{t('detail.plugin.queue.footHint')}</span>
              <div className="right">
                <button className="btn btn-secondary btn-sm" onClick={() => setShowQueue(false)}>
                  {t('common.close')}
                </button>
              </div>
            </>
          }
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
          {queue.ordered.length === 0 ? (
            <p className="queue-empty">{t('detail.plugin.queue.empty')}</p>
          ) : (
            <>
              <div className="queue-list-head">
                <span>{t('detail.plugin.queue.order')}</span>
                <span className="meta">
                  {t('detail.plugin.queue.total', { count: queue.ordered.length })}
                </span>
              </div>
              <ol className="plugin-queue-list">
                {queue.ordered.map((item) => (
                  <li key={item.operationId} className="plugin-queue-entry">
                    <PluginOperationPanel
                      t={t}
                      instanceId={instanceId}
                      operation={item}
                      operationId={item.operationId}
                      presentation="queue"
                      onChanged={onChanged}
                    />
                  </li>
                ))}
              </ol>
            </>
          )}
        </Modal>
      )}
    </>
  )
}
