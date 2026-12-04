import type { ReactNode } from 'react'
import { isCleartextEndpoint } from '@shared/endpoint'
import { instanceAddress, proxyAddress } from '@shared/contracts'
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
  authPhase: AuthPhase | undefined
  /** 是否显示「在浏览器中打开」：本机与 http/https 实例支持；本机需处于运行态。 */
  canOpenInBrowser: boolean
  onLogin: () => void
  onCopyAddress: () => void
  onOpenInBrowser: () => void
  /** 复制本机实例的访问 token；仅本机实例提供，非本机为 undefined 时不显示按钮。 */
  onCopyToken?: () => void
  /** 打开本机实例的数据目录；仅本机实例提供，非本机为 undefined 时不显示按钮。 */
  onOpenDirectory?: () => void
  /** 断开当前工作区；未连接（或无工作区）时不传，按钮不渲染。 */
  onDisconnect?: () => void
  onLogout: () => void
  /** 打开代理编辑对话框；仅 http 实例提供，其余传输类型没有代理。 */
  onEditProxy?: () => void
  /** 本机实例的实例管理开关；非本机实例不传，不渲染该小节。 */
  localSettings?: LocalInstanceSettings
}

/** 连接方式卡：地址/端口/认证模式等事实文本，登录/复制地址/在浏览器中打开/复制 token/打开目录/断开/登出操作。 */
export default function ConnectionCard(props: ConnectionCardProps): ReactNode {
  const {
    t,
    record,
    authPhase,
    canOpenInBrowser,
    onLogin,
    onCopyAddress,
    onOpenInBrowser,
    onCopyToken,
    onOpenDirectory,
    onDisconnect,
    onLogout,
    onEditProxy,
    localSettings
  } = props
  return (
    <div className="card selectable">
      <div className="card-head">
        <h3>{t('detail.connection')}</h3>
        <span className="meta">
          {record.transport === 'local'
            ? t('detail.loopback')
            : record.transport === 'ssh'
              ? t('detail.tunnelEncrypted')
              : t('detail.direct')}
        </span>
      </div>
      <dl className="kv">
        <dt>{t('detail.address')}</dt>
        <dd className="num">{instanceAddress(record)}</dd>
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
          <Icon name="copy" /> {t('detail.address')}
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
        {onOpenDirectory && (
          <button
            className="btn btn-secondary btn-sm"
            data-testid="open-instance-dir-btn"
            onClick={onOpenDirectory}
          >
            <Icon name="folder" /> {t('detail.openDir')}
          </button>
        )}
        {onDisconnect && (
          <button
            className="btn btn-secondary btn-sm"
            data-testid="disconnect-view-btn"
            onClick={onDisconnect}
          >
            <Icon name="close" /> {t('detail.disconnect')}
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
        <div className="mt12" data-testid="detail-instance-management">
          <div className="runtime-actions-divider" aria-hidden="true" />
          <div className="card-head card-head--bare mt12">
            <h3>{t('detail.instanceManagement')}</h3>
          </div>
          <div className="mt8" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label className="row" style={{ cursor: 'pointer' }}>
              <Switch
                checked={localSettings.autoStart}
                onChange={localSettings.onToggleAutoStart}
                disabled={localSettings.saving}
                ariaLabel={t('detail.autoStartLabel')}
                testId="detail-autostart"
              />
              <span>{t('detail.autoStartLabel')}</span>
            </label>
            <div className="row instance-restart-setting">
              <label className="row" style={{ cursor: 'pointer' }}>
                <Switch
                  checked={localSettings.autoRestart}
                  onChange={localSettings.onToggleAutoRestart}
                  disabled={localSettings.saving}
                  ariaLabel={t('detail.autoRestartLabel')}
                  testId="detail-autorestart"
                />
                <span>{t('detail.autoRestartLabel')}</span>
              </label>
              <InfoTip
                label={t('detail.autoRestartLabel')}
                text={t('detail.autoRestartHint')}
                placement="above-start"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
