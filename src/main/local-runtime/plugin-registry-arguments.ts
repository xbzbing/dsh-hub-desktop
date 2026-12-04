import type { PluginRegistryOption } from '@shared/contracts'
import { pluginRegistryUrl } from '@shared/settings'

function scopeOf(args: readonly string[]): string | null {
  for (const arg of args) {
    const match = /^(@[a-z0-9][\w.-]*)\/[a-z0-9]/i.exec(arg)
    if (match?.[1]) return match[1]
  }
  return null
}

/** scoped registry 必须覆盖项目配置，不能仅凭全局 registry 推断实际安装来源。 */
export function pluginRegistryArguments(
  args: readonly string[],
  registry: PluginRegistryOption | null | undefined,
  managed = false
): string[] {
  if (registry == null) return []
  const url = pluginRegistryUrl(registry)
  const scope = scopeOf(args)
  const global =
    args[0] === 'remove'
      ? [`--config.registry=${url}`]
      : managed
        ? [`--registry=${url}`]
        : ['--registry', url]
  return [...global, ...(scope ? [`--config.${scope}:registry=${url}`] : [])]
}

/** pnpm 10 的内部 npm-view 预检不转发 scoped CLI 参数，需同时提供环境覆盖。 */
export function pluginRegistryEnvironment(
  args: readonly string[],
  registry: PluginRegistryOption | null | undefined
): NodeJS.ProcessEnv {
  const scope = scopeOf(args)
  if (registry == null || !scope) return {}
  const url = pluginRegistryUrl(registry)
  return { [`npm_config_${scope}:registry`]: url, [`NPM_CONFIG_${scope}:registry`]: url }
}
