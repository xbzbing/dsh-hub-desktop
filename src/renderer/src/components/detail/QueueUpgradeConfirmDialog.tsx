import type { ReactNode } from 'react'
import type { PluginRegistryOption } from '@shared/contracts'
import { securityNeedsAcknowledgement } from '@shared/plugin-security'
import { fmtLogTime } from '../../lib/format'
import { queueApprovalCanSubmit } from '../../lib/plugin-upgrade-queue-ui'
import {
  usePluginQueueApproval,
  type PluginQueueApprovalInput
} from '../../lib/use-plugin-queue-approval'
import { Modal } from '../Modal'
import Select from '../Select'
import InstallConfirmPanel from './InstallConfirmPanel'
import PluginSecurityPanel from './PluginSecurityPanel'
import { REGISTRY_CHOICES, registryLabel } from './registry-choices'

/** A queue submission acknowledges one exact, opaque main-process approval, not completion. */
export default function QueueUpgradeConfirmDialog(
  props: PluginQueueApprovalInput & { queueBusy: boolean }
): ReactNode {
  const { t, instanceId, name, version, onClose } = props
  const {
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
    acceptSecurity,
    acceptCompatibility
  } = usePluginQueueApproval(props)

  const securityAck = approval !== null && securityNeedsAcknowledgement(approval.report)
  return (
    <Modal
      title={t(props.queueBusy ? 'detail.plugin.queue.title' : 'detail.plugin.queue.installNow')}
      closeLabel={t('common.close')}
      onClose={() => {
        if (!submitting) onClose()
      }}
      hideClose={submitting}
      className="modal-plugin modal-upgrade"
      testId="queue-upgrade-confirm-dialog"
      footer={
        <>
          <p className="meta modal-foot-copy">{t('detail.plugin.queue.note')}</p>
          <span className="right">
            <button
              className="btn btn-secondary btn-sm"
              disabled={submitting}
              onClick={onClose}
              data-testid="queue-upgrade-close"
            >
              {t(uncertain ? 'common.close' : 'common.cancel')}
            </button>
            <button
              className="btn btn-primary btn-sm"
              disabled={
                submitting ||
                (!uncertain &&
                  (loading ||
                    !queueApprovalCanSubmit(approval, securityAccepted, compatibilityAccepted)))
              }
              onClick={() => void (uncertain ? verifySubmission() : submit())}
              data-testid="queue-upgrade-confirm-submit"
            >
              {t(
                submitting
                  ? 'detail.plugin.operation.waiting'
                  : uncertain
                    ? 'detail.plugin.queue.verifySubmission'
                    : props.queueBusy
                      ? 'detail.plugin.queue.confirm'
                      : 'detail.plugin.queue.installNow'
              )}
            </button>
          </span>
        </>
      }
    >
      <p className="meta num">
        {name}@{version}
      </p>
      <Select
        ariaLabel={t('detail.plugin.installSource')}
        value={registry}
        disabled={submitting || uncertain}
        onChange={(value) => changeRegistry(value as PluginRegistryOption)}
        options={REGISTRY_CHOICES.map((choice) => ({
          value: choice.value,
          label: t(choice.labelKey)
        }))}
        testId="queue-upgrade-registry"
      />
      {loading && (
        <p className="meta mt12" role="status">
          {t('detail.plugin.queue.waiting')}
        </p>
      )}
      {error && (
        <p className="meta err-text mt12" role="alert" data-testid="queue-upgrade-error">
          {error}
        </p>
      )}
      {uncertain && (
        <p className="note n-warn mt12" role="status">
          {t('detail.plugin.queue.uncertain')}
        </p>
      )}
      {!loading && !approval && !uncertain && (
        <button className="btn btn-secondary btn-sm" onClick={refreshApproval}>
          {t('detail.plugin.retryCheck')}
        </button>
      )}
      {approval && (
        <>
          <p className="note n-info mt12" data-testid="queue-upgrade-baseline">
            {t(
              approval.previewSource === 'cached'
                ? 'detail.plugin.queue.cached'
                : 'detail.plugin.queue.fresh',
              {
                time: fmtLogTime(approval.baselineAt)
              }
            )}
          </p>
          <fieldset className="plugin-queue-confirm-fields" disabled={submitting || uncertain}>
            <InstallConfirmPanel
              t={t}
              instanceId={instanceId}
              plan={approval.plan}
              mode="upgrade"
              registryLabel={registryLabel(t, registry)}
              riskAccepted={compatibilityAccepted}
              onRiskChange={acceptCompatibility}
              securityPanel={
                <>
                  <PluginSecurityPanel
                    key={approval.approvalId}
                    t={t}
                    state={{ status: 'ready', report: approval.report }}
                    onRefresh={refreshApproval}
                  />
                  {securityAck && (
                    <label className="check mt12">
                      <input
                        type="checkbox"
                        checked={securityAccepted}
                        disabled={submitting || uncertain}
                        onChange={(event) => acceptSecurity(event.target.checked)}
                        data-testid="queue-upgrade-security-ack"
                      />
                      <span>{t('detail.plugin.queue.securityAck')}</span>
                    </label>
                  )}
                </>
              }
            />
          </fieldset>
        </>
      )}
    </Modal>
  )
}
