import { useId, type ReactNode } from 'react'
import { isCleartextEndpoint } from '@shared/endpoint'
import { proxyAddress } from '@shared/contracts'
import type { AuthPhase, InstanceRecord } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { Icon } from '../../lib/icons'
import { showAuthActions } from '../../lib/auth-actions'
import { InfoTip } from '../InfoTip'
import Switch from '../Switch'

/** 本机实例的即时开关：自动拉起与意外退出自动重启。 */
export interface LocalInstanceSettings {
  autoStart: boolean
  autoRestart: boolean
  /** 保存中：两个开关一起禁用，避免并发写入同一实例。 */
  saving: boolean
  onToggleAutoStart: (next: boolean) => void
  onToggleAutoRestart: (next: boolean) => void
}

export interface ConnectionCardProps {
  t: Translator
  record: InstanceRecord
  /** 展示与复制共用的有效连接地址。 */
  address: string
  authPhase: AuthPhase | undefined
  /** 是否显示「在浏览器中打开」：本机与 http/https 实例支持；本机需处于运行态。 */
  canOpenInBrowser: boolean
  onLogin: () => void
  onCopyAddress: () => void
  onOpenInBrowser: () => void
  /** 复制本机实例的访问 token；仅本机实例提供，非本机为 undefined 时不显示按钮。 */
  onCopyToken?: () => void
  onLogout: () => void
  /** 打开代理编辑对话框；仅 http 实例提供，其余传输类型没有代理。 */
  onEditProxy?: () => void
  /** 本机实例的实例管理开关；非本机实例不传，不渲染该小节。 */
  localSettings?: LocalInstanceSettings
}

/** 连接方式卡：连接事实与登录、复制地址、浏览器打开、复制 token、登出操作。 */
export default function ConnectionCard(props: ConnectionCardProps): ReactNode {
  const {
    t,
    record,
    address,
    authPhase,
    canOpenInBrowser,
    onLogin,
    onCopyAddress,
    onOpenInBrowser,
    onCopyToken,
    onLogout,
    onEditProxy,
    localSettings
  } = props
  const autoStartId = useId()
  const autoRestartId = useId()
  return (
    <div className="card connection-card management-card selectable" data-testid="connection-card">
      <div className="management-card-head">
        <div className="management-heading">
          <span className="management-icon">
            <Icon name="link" />
          </span>
          <h3>{t('detail.connection')}</h3>
        </div>
        <span className="meta">
          {record.transport === 'local'
            ? t('detail.loopback')
            : record.transport === 'ssh'
              ? t('detail.tunnelEncrypted')
              : t('detail.direct')}
        </span>
      </div>
      <dl className={`kv${record.transport === 'local' ? ' connection-endpoint' : ''}`}>
        <dt className={record.transport === 'local' ? 'connection-endpoint-label' : undefined}>
          {t('detail.address')}
        </dt>
        <dd className="num">{address}</dd>
        {record.transport === 'ssh' && (
          <>
            <dt>{t('detail.sshPort')}</dt>
            <dd className="num">{record.port}</dd>
            <dt>{t('detail.remotePort')}</dt>
            <dd className="num">{record.remotePort}</dd>
            <dt>{t('detail.tunnel')}</dt>
            <dd className="num">
              {record.localPort ? `127.0.0.1:${record.localPort}` : t('detail.unassigned')}
            </dd>
            <dt>{t('detail.identityFile')}</dt>
            <dd className="num">{record.identityFile ?? t('detail.defaultAgentFirst')}</dd>
          </>
        )}
        {record.transport === 'http' && (
          <>
            <dt>{t('detail.authMode')}</dt>
            <dd>
              {record.authMode === 'none'
                ? t('detail.authNone')
                : record.authMode === 'gateway'
                  ? t('detail.authGateway')
                  : t('detail.authAuto')}
            </dd>
            <dt>{t('detail.proxy')}</dt>
            <dd className="proxy-row" data-testid="detail-proxy">
              <span className="num">
                {record.proxy ? proxyAddress(record.proxy) : t('detail.proxyNone')}
              </span>
              {onEditProxy && (
                <button
                  className="btn btn-ghost btn-sm kv-inline-btn"
                  onClick={onEditProxy}
                  data-testid="edit-proxy-btn"
                  title={t('detail.editProxy')}
                >
                  <Icon name="edit" /> {t('detail.editProxy')}
                </button>
              )}
            </dd>
          </>
        )}
      </dl>
      {/* 直连 HTTP 使用明文数据连接，显示可访问的常驻警告。 */}
      {record.transport === 'http' && isCleartextEndpoint(record.endpointUrl) && (
        <span
          className="warn-pill"
          data-testid="cleartext-warning"
          data-tip={t('detail.cleartextWarning')}
          aria-label={t('detail.cleartextWarning')}
          tabIndex={0}
        >
          <Icon name="alert" />
          <span>{t('detail.cleartextBadge')}</span>
        </span>
      )}
      <div className="row mt12">
        {showAuthActions(record) && (
          <button className="btn btn-primary btn-sm" data-testid="login-btn" onClick={onLogin}>
            <Icon name="key" /> {/* 已连接时显示“重新登录”，否则显示“登录”。 */}
            {authPhase === 'connected' ? t('detail.relogin') : t('detail.login')}
          </button>
        )}
        <button className="btn btn-secondary btn-sm" onClick={onCopyAddress}>
          <Icon name="copy" /> {t('detail.copyAddress')}
        </button>
        {canOpenInBrowser && (
          <button
            className="btn btn-secondary btn-sm"
            data-testid="open-in-browser-btn"
            onClick={onOpenInBrowser}
          >
            <Icon name="external" /> {t('detail.openInBrowser')}
          </button>
        )}
        {onCopyToken && (
          <button
            className="btn btn-secondary btn-sm"
            data-testid="copy-token-btn"
            onClick={onCopyToken}
          >
            <Icon name="copy" /> {t('detail.copyToken')}
          </button>
        )}
        {/* 仅在已连接时显示登出操作。 */}
        {showAuthActions(record) && authPhase === 'connected' && (
          <button className="btn btn-secondary btn-sm" data-testid="logout-btn" onClick={onLogout}>
            <Icon name="close" /> {t('detail.logout')}
          </button>
        )}
      </div>
      {/* 实例管理：自动拉起与自动重启是本机实例的即时开关，放在连接操作之后。 */}
      {localSettings !== undefined && (
        <div
          className="instance-settings"
          data-testid="detail-instance-management"
          aria-busy={localSettings.saving}
        >
          <div className="management-heading instance-settings-heading">
            <Icon name="gear" />
            <h3>{t('detail.instanceManagement')}</h3>
          </div>
          <div className="instance-setting" data-testid="detail-autostart-setting">
            <div className="instance-setting-copy">
              <div className="row instance-setting-title">
                <label htmlFor={autoStartId}>{t('detail.autoStartLabel')}</label>
                <InfoTip
                  label={t('detail.autoStartLabel')}
                  text={t('detail.autoStartHint')}
                  placement="above-start"
                />
              </div>
            </div>
            <Switch
              id={autoStartId}
              checked={localSettings.autoStart}
              onChange={localSettings.onToggleAutoStart}
              disabled={localSettings.saving}
              ariaLabel={t('detail.autoStartLabel')}
              testId="detail-autostart"
            />
          </div>
          <div className="instance-setting" data-testid="detail-autorestart-setting">
            <div className="instance-setting-copy">
              <div className="row instance-setting-title">
                <label htmlFor={autoRestartId}>{t('detail.autoRestartLabel')}</label>
                <InfoTip
                  label={t('detail.autoRestartLabel')}
                  text={t('detail.autoRestartHint')}
                  placement="above-start"
                />
              </div>
            </div>
            <Switch
              id={autoRestartId}
              checked={localSettings.autoRestart}
              onChange={localSettings.onToggleAutoRestart}
              disabled={localSettings.saving}
              ariaLabel={t('detail.autoRestartLabel')}
              testId="detail-autorestart"
            />
          </div>
        </div>
      )}
    </div>
  )
}
