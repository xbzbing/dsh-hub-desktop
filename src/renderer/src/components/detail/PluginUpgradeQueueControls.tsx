import { useState, type ReactNode } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { Icon } from '../../lib/icons'
import { pluginQueuePresentation } from '../../lib/plugin-upgrade-queue-ui'

/** 摘要只读主进程快照；继续仅放行失败或确认变化暂停的普通条目。 */
export default function PluginUpgradeQueueControls(props: {
  t: Translator
  instanceId: string
  operations: PluginOperationSnapshot[]
  onChanged?: () => void
}): ReactNode {
  const { t, instanceId, operations, onChanged } = props
  const queue = pluginQueuePresentation(operations)
  const [resuming, setResuming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const resume = async (): Promise<void> => {
    if (!queue.canResume || resuming) return
    setResuming(true)
    setError(null)
    try {
      const result = await window.dshHub.plugin.resumeUpgradeQueue(instanceId)
      if (!result.ok) setError(result.message)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setResuming(false)
      onChanged?.()
    }
  }
  if (queue.waiting.length === 0) return null
  const paused = queue.paused.length > 0
  const running = queue.primary && !queue.waiting.includes(queue.primary) ? queue.primary : null
  const runningLabel = running
    ? running.targetVersion
      ? `${running.name}@${running.targetVersion}`
      : running.name
    : null
  const note = paused
    ? (queue.paused[0]?.pauseReason?.message ?? null)
    : runningLabel
      ? t('detail.plugin.queue.runningNote', { name: runningLabel })
      : t('detail.plugin.queue.pendingNote')
  return (
    <section
      className={`queue-summary${paused ? ' is-paused' : running ? ' is-running' : ''}`}
      data-testid="plugin-queue-controls"
      aria-live="polite"
    >
      <span className="queue-summary-icon" aria-hidden="true">
        <Icon name={paused ? 'alert' : running ? 'refresh' : 'clock'} size={15} />
      </span>
      <div className="queue-summary-copy">
        <p className="queue-summary-title">
          {t(
            paused
              ? 'detail.plugin.queue.paused'
              : running
                ? 'detail.plugin.queue.running'
                : 'detail.plugin.queue.pending'
          )}
        </p>
        {note && <p className="queue-summary-note">{note}</p>}
      </div>
      <div className="queue-summary-actions">
        <span className="meta">
          {t('detail.plugin.queue.count', { count: queue.waiting.length })}
        </span>
        {queue.canResume && (
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => void resume()}
            disabled={resuming}
            data-testid="plugin-queue-resume"
          >
            {t(resuming ? 'detail.plugin.queue.resuming' : 'detail.plugin.queue.resume')}
          </button>
        )}
        {error && (
          <span className="meta err-text" role="alert">
            {error}
          </span>
        )}
      </div>
    </section>
  )
}
