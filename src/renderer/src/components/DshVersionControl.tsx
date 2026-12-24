import type { ReactNode } from 'react'
import { Icon, type IconName } from '../lib/icons'
import { PHASE_KEYS, REASON_KEYS } from '../lib/version-phases'
import { useAppStore } from '../store'
import type { DshVersionControl } from './useDshVersionControl'

const ACTION_LABELS = {
  check: 'detail.version.check',
  upgrade: 'detail.version.upgrade',
  'check-retry': 'detail.version.retry',
  'upgrade-retry': 'detail.version.retry'
} as const

const ACTION_TEST_IDS = {
  check: 'check-version-btn',
  upgrade: 'upgrade-btn',
  'check-retry': 'check-retry-btn',
  'upgrade-retry': 'upgrade-retry-btn'
} as const

/** 本机版本状态与主要操作共用固定区域；升级只展示真实阶段，错误详情默认折叠。 */
export function DshVersionPanel({ control }: { control: DshVersionControl | null }): ReactNode {
  const t = useAppStore((state) => state.t)
  if (control === null) return null
  const { versionCheck, checkError, upgradeFail, progress, active, checking } = control
  const busy = checking || active
  let title = t('detail.version.title')
  let description = t('detail.version.checkHint')
  let icon: IconName = 'info'
  let tone = ''
  let statusTestId: string | undefined
  let errorDetail: string | null = null
  let action: keyof typeof ACTION_LABELS = 'check'

  if (active && progress?.phase !== 'done' && progress?.phase !== 'error') {
    const phase = progress?.phase
    title =
      phase === 'checking' || phase === 'downloading' || phase === 'installing'
        ? t(PHASE_KEYS[phase])
        : t('detail.version.upgrade')
    description = progress?.version ? `v${progress.version}` : ''
    icon = 'sync'
    tone = 'active'
    statusTestId = 'upgrade-progress'
    action = 'upgrade'
  } else if (checking) {
    title = t('detail.version.checking')
    description = ''
    icon = 'sync'
    tone = 'active'
  } else if (checkError !== null || upgradeFail !== null) {
    const checkFailed = checkError !== null
    title = t(
      checkFailed ? 'detail.version.checkFailedSummary' : 'detail.version.upgradeFailedSummary'
    )
    description = ''
    errorDetail = checkFailed ? checkError : upgradeFail
    icon = 'alert'
    tone = 'error'
    statusTestId = checkFailed ? 'version-check-error' : 'upgrade-error'
    action = checkFailed ? 'check-retry' : 'upgrade-retry'
  } else if (versionCheck !== null) {
    const availableText = t('detail.version.available', { latest: versionCheck.latest })
    const systemNote =
      versionCheck.systemPrefix === undefined
        ? ''
        : t('detail.version.systemNpmGlobal', { prefix: versionCheck.systemPrefix })
    statusTestId = 'version-check-result'
    if (!versionCheck.canUpgrade) {
      const reason = t(REASON_KEYS[versionCheck.reason ?? 'not-local'])
      title = versionCheck.hasUpdate ? availableText : reason
      description = versionCheck.hasUpdate ? reason : ''
    } else if (versionCheck.hasUpdate) {
      title = availableText
      description = systemNote
      icon = 'refresh'
      tone = 'update'
      action = 'upgrade'
    } else {
      title = t('detail.version.upToDate')
      description = systemNote
      icon = 'check'
      tone = 'success'
    }
  } else if (progress?.phase === 'done') {
    title = t(PHASE_KEYS.done)
    description = progress.version ? `v${progress.version}` : ''
    icon = 'check'
    tone = 'success'
    statusTestId = 'upgrade-done'
  }

  const upgradeAction = action === 'upgrade' || action === 'upgrade-retry'
  const retryAction = action === 'check-retry' || action === 'upgrade-retry'
  const actionTestId = ACTION_TEST_IDS[action]
  const actionLabel = checking ? t('detail.version.checking') : t(ACTION_LABELS[action])
  const runCheck = (): void => {
    if (!control.checking && !control.active) void control.runCheck()
  }
  const runUpgrade = (): void => {
    if (!control.checking && !control.active) void control.runUpgrade()
  }

  return (
    <div
      className={`dsh-version-control${tone ? ` dsh-version-control--${tone}` : ''}`}
      data-testid="version-manage"
    >
      <div
        className="dsh-version-control__status"
        role={errorDetail !== null ? 'alert' : 'status'}
        aria-live={errorDetail !== null ? 'assertive' : 'polite'}
        aria-atomic="true"
        aria-busy={busy}
      >
        <Icon
          name={icon}
          className={`dsh-version-control__icon${tone === 'active' ? ' dsh-version-control__icon--spin' : ''}`}
        />
        <div className="dsh-version-control__copy">
          <p className="meta dsh-version-control__title" title={title} data-testid={statusTestId}>
            {title}
          </p>
          <p className="meta dsh-version-control__description" title={description || undefined}>
            {description}
          </p>
          <details
            key={errorDetail === null ? 'no-error' : `error:${errorDetail}`}
            className="dsh-version-control__details"
            hidden={errorDetail === null}
          >
            <summary>{t('detail.version.details')}</summary>
            <div className="dsh-version-control__details-body">
              <pre>{errorDetail}</pre>
            </div>
          </details>
        </div>
      </div>
      <div className="dsh-version-control__actions">
        <button
          type="button"
          className={`btn btn-${upgradeAction && !retryAction ? 'primary' : 'secondary'} btn-sm`}
          onClick={upgradeAction ? runUpgrade : runCheck}
          disabled={busy}
          data-testid={actionTestId}
        >
          <Icon name={upgradeAction ? 'refresh' : 'sync'} />
          {actionLabel}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm btn-icon dsh-version-control__recheck"
          onClick={runCheck}
          disabled={busy}
          hidden={!upgradeAction}
          title={t('detail.version.check')}
          aria-label={t('detail.version.check')}
          data-testid={upgradeAction ? 'check-version-btn' : undefined}
        >
          <Icon name="sync" />
        </button>
      </div>
    </div>
  )
}
