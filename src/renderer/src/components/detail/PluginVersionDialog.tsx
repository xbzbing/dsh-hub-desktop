import { useEffect, useState, type ReactNode } from 'react'
import type { PluginInfo, PluginRegistryOption, PluginVersionCatalog } from '@shared/contracts'
import type { Translator } from '@shared/i18n'
import { pluginRegistryFromUrl } from '@shared/settings'
import { defaultPluginVersion, selectablePluginVersion } from '../../lib/plugins-card-state'
import { fmtLogTime } from '../../lib/format'
import { useAppStore } from '../../store'
import { Modal } from '../Modal'
import Select from '../Select'
import { REGISTRY_CHOICES, registryLabel } from './registry-choices'

/** 只选择目标版本；包体扫描与安装授权留在精确版本确认步骤。 */
export default function PluginVersionDialog(props: {
  t: Translator
  instanceId: string
  plugin: PluginInfo
  catalog?: PluginVersionCatalog
  /** Busy profiles use only the previously checked directory, never a profile read. */
  cachedOnly?: boolean
  onClose: () => void
  onSelect: (version: string, registry: PluginRegistryOption) => void
}): ReactNode {
  const { t, instanceId, plugin, onClose, onSelect } = props
  const npmRegistry = useAppStore((state) => state.settings.npmRegistry)
  const [registry, setRegistry] = useState<PluginRegistryOption>(
    () => props.catalog?.registry ?? pluginRegistryFromUrl(npmRegistry)
  )
  const [catalog, setCatalog] = useState<PluginVersionCatalog | null>(() => props.catalog ?? null)
  const [selected, setSelected] = useState<string | null>(() =>
    props.catalog ? defaultPluginVersion(props.catalog) : null
  )
  const [showPrerelease, setShowPrerelease] = useState(false)
  const [loading, setLoading] = useState(!props.catalog)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (props.cachedOnly) return
    if (props.catalog?.registry === registry && retry === 0) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setCatalog(null)
    setSelected(null)
    void window.dshHub.plugin.listVersions(instanceId, plugin.name, { registry }).then((result) => {
      if (cancelled) return
      setLoading(false)
      if (!result.ok) {
        setError(result.message)
        return
      }
      if (result.value.current !== plugin.version) {
        setError(t('detail.plugin.catalogStale'))
        return
      }
      setCatalog(result.value)
      setSelected(defaultPluginVersion(result.value))
    })
    return () => {
      cancelled = true
    }
  }, [instanceId, plugin.name, plugin.version, props.catalog, props.cachedOnly, registry, retry, t])

  const candidates = catalog?.versions.filter((item) => showPrerelease || !item.prerelease) ?? []
  const choice = candidates.find((item) => item.version === selected)
  const canContinue = !loading && choice !== undefined && selectablePluginVersion(choice)

  return (
    <Modal
      title={t('detail.plugin.selectVersion')}
      onClose={onClose}
      closeLabel={t('common.close')}
      className="modal-plugin"
      testId="plugin-version-dialog"
      footer={
        <>
          <button className="btn btn-secondary btn-sm" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn btn-primary btn-sm"
            disabled={!canContinue}
            data-testid="plugin-version-continue"
            onClick={() => {
              if (canContinue && choice) onSelect(choice.version, registry)
            }}
          >
            {t('detail.plugin.versionContinue')}
          </button>
        </>
      }
    >
      <p className="meta">
        {plugin.name} · {t('detail.plugin.currentVersion', { version: plugin.version })}
      </p>
      <Select
        ariaLabel={t('detail.plugin.installSource')}
        value={registry}
        disabled={props.cachedOnly}
        onChange={(value) => {
          setCatalog(null)
          setSelected(null)
          setRegistry(value as PluginRegistryOption)
        }}
        options={REGISTRY_CHOICES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
        testId="plugin-version-registry"
      />
      {props.cachedOnly && (
        <p className="meta mt8" data-testid="plugin-version-cached-note">
          {t('detail.plugin.queue.cachedCatalog')}
        </p>
      )}
      <p className="meta mt8">{t('detail.plugin.versionDefaultNote')}</p>
      <label className="plugin-version-prerelease">
        <input
          type="checkbox"
          checked={showPrerelease}
          onChange={(event) => {
            setShowPrerelease(event.target.checked)
            if (!event.target.checked && choice?.prerelease) setSelected(null)
          }}
        />
        {t('detail.plugin.showPrerelease')}
      </label>
      {loading && (
        <p className="meta" role="status">
          {t('detail.plugin.checking')}
        </p>
      )}
      {error && (
        <div className="note n-warn">
          <span>{error}</span>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setRetry((value) => value + 1)}
          >
            {t('detail.plugin.retryCheck')}
          </button>
        </div>
      )}
      {catalog && (
        <>
          <p className="meta">
            {registryLabel(t, registry)} · dsh {catalog.dshVersion}
          </p>
          <fieldset className="plugin-version-list">
            <legend>{t('detail.plugin.newerVersions')}</legend>
            {candidates.length === 0 && <p className="meta">{t('detail.plugin.noStableUpdate')}</p>}
            {candidates.map((item) => (
              <label className="plugin-version-option" key={item.version}>
                <input
                  type="radio"
                  name="plugin-target-version"
                  value={item.version}
                  checked={selected === item.version}
                  disabled={!selectablePluginVersion(item)}
                  onChange={() => setSelected(item.version)}
                />
                <span className="plugin-version-content">
                  <span className="row">
                    <strong className="num">{item.version}</strong>
                    {item.version === catalog.recommended && (
                      <span className="badge">{t('detail.plugin.versionRecommended')}</span>
                    )}
                    {item.prerelease && (
                      <span className="badge">{t('detail.plugin.versionPrerelease')}</span>
                    )}
                    {item.tags.map((tag) => (
                      <span className="badge" key={tag}>
                        {tag}
                      </span>
                    ))}
                  </span>
                  <span className="meta">
                    {item.publishedAt
                      ? fmtLogTime(item.publishedAt)
                      : t('detail.plugin.publishedUnknown')}
                  </span>
                  <span className={item.compatible === true ? 'meta' : 'meta err-text'}>
                    {t(
                      item.compatible === null
                        ? 'detail.plugin.confirmCompatUnknown'
                        : item.compatible
                          ? 'detail.plugin.confirmCompatOk'
                          : 'detail.plugin.confirmCompatFail'
                    )}{' '}
                    · dsh {item.dshPeer ?? '—'}
                  </span>
                  {!item.bundle && (
                    <span className="meta err-text">{t('detail.plugin.versionNotBundle')}</span>
                  )}
                  {item.deprecated && (
                    <span className="meta err-text">
                      {t('detail.plugin.versionDeprecated', { reason: item.deprecated })}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </fieldset>
          {!showPrerelease && catalog.versions.some((item) => item.prerelease) && (
            <p className="meta">{t('detail.plugin.prereleaseHidden')}</p>
          )}
          {catalog.omitted > 0 && (
            <p className="meta">{t('detail.plugin.versionsOmitted', { count: catalog.omitted })}</p>
          )}
        </>
      )}
    </Modal>
  )
}
