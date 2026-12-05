import { useState, type ReactNode } from 'react'
import type { PluginOperationSnapshot } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { pluginQueuePresentation } from '../../lib/plugin-upgrade-queue-ui'

/** Resume only the remaining ordinary paused entries; never retries a failed operation. */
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
  return (
    <div className="plugin-queue-controls" data-testid="plugin-queue-controls">
      <span className="meta">
        {t('detail.plugin.queue.count', { count: queue.waiting.length })}
      </span>
      {queue.paused.length > 0 && <strong>{t('detail.plugin.queue.paused')}</strong>}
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
  )
}
