import type {
  LocalInstance,
  PluginRegistryOption,
  PluginVersion,
  PluginVersionCatalog
} from '@shared/contracts'
import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'
import type { CommandResult } from './exec-file'
import type { DshCommandEntry } from './plugin-dsh-entry'
import {
  comparePluginVersions,
  evaluatePluginVersionCompatibility,
  pluginSemver
} from './plugin-version-compatibility'

export interface PluginVersionCatalogDeps {
  runPlugin(
    instance: LocalInstance,
    args: string[],
    resolved: DshCommandEntry,
    registry: PluginRegistryOption,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<CommandResult>
}

export interface PluginVersionCatalogReader {
  read(
    instance: LocalInstance,
    current: { name: string; version: string },
    resolved: DshCommandEntry,
    registry: PluginRegistryOption,
    signal?: AbortSignal
  ): Promise<PluginVersionCatalog>
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parseAnswer(result: CommandResult): unknown {
  if (result.code !== 0) throw new Error('Registry command failed')
  return JSON.parse(result.stdout) as unknown
}

function publication(time: Record<string, unknown>, version: string): string | null {
  const value = time[version]
  return typeof value === 'string' && value !== '' ? value : null
}

/** 只运行 view 命令；目录失败上抛，单个版本的失败保留为不可直接安装的 unknown。 */
export function createPluginVersionCatalogReader(
  deps: PluginVersionCatalogDeps
): PluginVersionCatalogReader {
  return {
    async read(instance, current, resolved, registry, signal) {
      signal?.throwIfAborted()
      if (
        current.name.length > 214 ||
        !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(current.name)
      )
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.catalog.invalidName')
        )
      if (!pluginSemver(current.version))
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.catalog.invalidInstalledVersion', { name: current.name })
        )

      let answer: unknown
      try {
        answer = parseAnswer(
          await deps.runPlugin(
            instance,
            ['view', current.name, 'versions', 'time', 'dist-tags', '--json'],
            resolved,
            registry,
            { timeoutMs: 20_000, ...(signal ? { signal } : {}) }
          )
        )
        signal?.throwIfAborted()
        const listed = record(answer).versions ?? answer
        if (typeof listed !== 'string' && !Array.isArray(listed))
          throw new Error('No versions returned')
      } catch {
        signal?.throwIfAborted()
        throw new InstanceStoreError(
          'io-error',
          pluginMessage('main.plugin.catalog.readFailed', { name: current.name })
        )
      }

      const fields = record(answer)
      const listed = fields.versions ?? answer
      const all = typeof listed === 'string' ? [listed] : (listed as unknown[])
      const time = record(fields.time)
      const tags = Object.entries(record(fields['dist-tags']))
      const newer = [
        ...new Set(
          all.filter(
            (version): version is string =>
              pluginSemver(version) !== null &&
              typeof version === 'string' &&
              comparePluginVersions(version, current.version) > 0
          )
        )
      ].sort((a, b) => comparePluginVersions(b, a))
      const versions: PluginVersion[] = newer.slice(0, 20).map((version) => ({
        version,
        publishedAt: publication(time, version),
        tags: tags.filter(([, tagged]) => tagged === version).map(([tag]) => tag),
        prerelease: (pluginSemver(version)?.prerelease.length ?? 0) > 0,
        deprecated: null,
        bundle: false,
        compatible: null,
        dshPeer: null
      }))

      let cursor = 0
      async function lookup(): Promise<void> {
        while (cursor < versions.length) {
          signal?.throwIfAborted()
          const index = cursor++
          const candidate = versions[index]
          if (!candidate) continue
          try {
            const meta = record(
              parseAnswer(
                await deps.runPlugin(
                  instance,
                  [
                    'view',
                    `${current.name}@${candidate.version}`,
                    'name',
                    'version',
                    'engines',
                    'peerDependencies',
                    'deprecated',
                    'dsh',
                    '--json'
                  ],
                  resolved,
                  registry,
                  { timeoutMs: 20_000, ...(signal ? { signal } : {}) }
                )
              )
            )
            signal?.throwIfAborted()
            if (meta.name !== current.name || meta.version !== candidate.version) continue
            const bundle = record(record(meta.dsh).bundle)
            versions[index] = {
              ...candidate,
              ...evaluatePluginVersionCompatibility(meta, resolved.version),
              deprecated:
                typeof meta.deprecated === 'string' && meta.deprecated !== ''
                  ? meta.deprecated
                  : null,
              bundle: typeof bundle.patch === 'string' && bundle.patch.trim() !== ''
            }
          } catch {
            signal?.throwIfAborted()
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, versions.length) }, lookup))
      signal?.throwIfAborted()
      return {
        name: current.name,
        current: current.version,
        registry,
        dshVersion: resolved.version,
        versions,
        omitted: newer.length - versions.length,
        recommended:
          versions.find(
            (candidate) =>
              candidate.bundle &&
              candidate.compatible === true &&
              !candidate.prerelease &&
              candidate.deprecated === null
          )?.version ?? null,
        publishedAt: publication(time, current.version)
      }
    }
  }
}
