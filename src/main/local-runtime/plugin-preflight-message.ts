/** 预检失败给用户的提示：按失败类别与安装档位组装原因与处置建议；pnpm 原文已写入 profile 操作日志。 */
import type { PluginRegistryOption } from '@shared/settings'
import { pluginMessage } from './plugin-messages'
import type { PluginPreflightError } from './plugin-preflight'

/** 目标规格的包名部分：`@scope/name@1.0.0` → `@scope/name`，`name@1.0.0` → `name`。 */
function specName(spec: string): string {
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

/** registry 档位显示名；与向导预设同一套文案。 */
function registryLabel(registry: PluginRegistryOption): string {
  return pluginMessage(registry === 'npmjs' ? 'wizard.registryNpmjs' : 'wizard.registryNpmmirror')
}

/**
 * 组装预检失败文案（整句在 catalog，代码不拼中文标点）：
 * - 失败的是 profile 已有依赖（与目标插件无关）→ 点名该依赖；
 * - 处置建议按安装源分档：官方源缺版本只能核对发布，镜像才谈切换或等待同步；
 * - 供应链校验只陈述「未通过」这一事实；网络失败不点名具体主机；
 * - 无法归类时回退 pnpm 输出尾部原文（与旧版一致）。
 */
export function preflightFailureMessage(
  error: PluginPreflightError,
  registry: PluginRegistryOption
): string {
  const { failure } = error
  const source = registryLabel(registry)
  const onMirror = registry !== 'npmjs'
  switch (failure.kind) {
    case 'missing-version': {
      const target = specName(failure.spec)
      const params = {
        registry: source,
        target,
        version: failure.packageVersion ?? '',
        pkg: failure.packageName ?? ''
      }
      if (failure.packageName && failure.packageName !== target)
        return pluginMessage(
          onMirror
            ? 'main.plugin.preflight.missingDepNpmmirror'
            : 'main.plugin.preflight.missingDepNpmjs',
          params
        )
      return pluginMessage(
        onMirror
          ? 'main.plugin.preflight.missingTargetNpmmirror'
          : 'main.plugin.preflight.missingTargetNpmjs',
        params
      )
    }
    case 'supply-chain':
      return pluginMessage(
        onMirror
          ? 'main.plugin.preflight.supplyChainNpmmirror'
          : 'main.plugin.preflight.supplyChainNpmjs',
        { registry: source, passed: failure.passed ?? 0, total: failure.total ?? 0 }
      )
    case 'network':
      return pluginMessage('main.plugin.preflight.network', { registry: source })
    default:
      return pluginMessage('main.plugin.preflight.failed', { reason: error.message })
  }
}
