import type { ReactNode } from 'react'
import type { InstanceRecord, InstanceStatusEvent } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { Icon } from '../../lib/icons'
import type { DisplayStatus } from '../../lib/format'
import { DshVersionPanel } from '../DshVersionControl'
import type { DshVersionControl } from '../useDshVersionControl'

/** 运行时操作回调集合：工作区、目录、启停与编辑。 */
export interface RuntimeActions {
  openOrStart: () => void
  restart: () => void
  stop: () => void
  edit: () => void
  /** 仅本机实例提供目录入口。 */
  openDirectory?: () => void
  /** 可断开当前工作区时提供，不停止实例进程。 */
  disconnect?: () => void
}

/** 运行时控制态：是否可控（hub 托管）、重启/关闭进行中。 */
export interface RuntimeControlState {
  canControl: boolean
  restarting: boolean
  stopping: boolean
}

export interface RuntimeCardProps {
  t: Translator
  record: InstanceRecord
  status: InstanceStatusEvent | undefined
  display: DisplayStatus
  version: string
  runCommand: string | null
  control: RuntimeControlState
  versionControl: DshVersionControl | null
  actions: RuntimeActions
}

/** 运行环境卡：版本与启动命令，提供工作区、目录、启停、编辑和版本更新操作。 */
export default function RuntimeCard(props: RuntimeCardProps): ReactNode {
  const { t, record, status, display, version, runCommand, control, versionControl, actions } =
    props
  const { canControl, restarting, stopping } = control
  return (
    <div className="card runtime-card management-card selectable" data-testid="runtime-card">
      <div className="management-card-head">
        <div className="management-heading">
          <span className="management-icon">
            <Icon name={record.transport === 'local' ? 'local' : 'remote'} />
          </span>
          <h3>{t('detail.runtime')}</h3>
          <span className="badge">
            {record.transport === 'local' ? t('detail.localSide') : t('detail.remoteSide')}
          </span>
        </div>
        <div className="runtime-header-actions">
          {actions.openDirectory && (
            <button
              className="btn btn-ghost btn-sm btn-icon"
              onClick={actions.openDirectory}
              data-testid="open-instance-dir-btn"
              title={t('detail.openDir')}
              aria-label={t('detail.openDir')}
            >
              <Icon name="folder" />
            </button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={actions.edit} data-testid="edit-btn">
            <Icon name="edit" /> {t('edit.openButton')}
          </button>
        </div>
      </div>
      <div className="runtime-version">
        <span className="meta">{t('detail.dshVersion')}</span>
        <span className="runtime-version-number num" data-testid="runtime-version">
          {version}
        </span>
      </div>
      <DshVersionPanel control={versionControl} />
      {runCommand !== null && (
        <details className="runtime-command" data-testid="runtime-command">
          <summary>
            <Icon name="doc" /> {t('detail.runCommand')}
            <Icon name="chevron-down" />
          </summary>
          <pre>{runCommand}</pre>
        </details>
      )}
      <div className="runtime-actions-wrap">
        <div className="runtime-actions-divider" aria-hidden="true" />
        <div className="row mt16 runtime-actions" data-testid="runtime-actions">
          <div className="runtime-workspace-actions">
            <button
              className="btn btn-primary btn-sm"
              onClick={actions.openOrStart}
              disabled={display === 'connecting'}
              data-testid="open-view-btn"
            >
              <Icon name="external" />
              {display === 'connecting'
                ? t('detail.openingWorkspace')
                : status?.status === 'running'
                  ? t('detail.openWorkspace')
                  : t('detail.startWorkspace')}
            </button>
            {actions.disconnect && (
              <button
                className="btn btn-secondary btn-sm"
                data-testid="disconnect-view-btn"
                onClick={actions.disconnect}
              >
                <Icon name="close" /> {t('detail.disconnect')}
              </button>
            )}
          </div>
          <div className="runtime-actions-secondary">
            {/* 重启只针对 hub 拉起的运行中进程；外部接管的进程归用户所有。 */}
            {canControl && (
              <button
                className="btn btn-secondary btn-sm"
                onClick={actions.restart}
                disabled={restarting}
                data-testid="restart-btn"
              >
                <Icon name="refresh" /> {restarting ? t('detail.restarting') : t('detail.restart')}
              </button>
            )}
            {/* 关闭实例：断开工作区并停止 hub 托管的运行中进程；外部接管进程归用户所有，不提供。 */}
            {canControl && (
              <button
                className="btn btn-danger btn-sm"
                onClick={actions.stop}
                disabled={stopping}
                data-testid="stop-btn"
              >
                <Icon name="power" /> {stopping ? t('detail.stopping') : t('detail.stop')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
