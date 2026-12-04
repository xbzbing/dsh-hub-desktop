import { useId } from 'react'
import type { ReactNode } from 'react'
import type { Translator } from '@shared/i18n'

export default function PluginStopConsent(props: {
  t: Translator
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  testId: string
}): ReactNode {
  const { t, checked, disabled, onChange, testId } = props
  const hintId = useId()

  return (
    <div className="plugin-stop-consent">
      <label className="check">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          aria-describedby={hintId}
          data-testid={testId}
        />
        <span>{t('detail.plugin.stopConsent')}</span>
      </label>
      <p id={hintId} className="meta plugin-stop-consent-hint">
        {t('detail.plugin.stopConsentHint')}
      </p>
    </div>
  )
}
