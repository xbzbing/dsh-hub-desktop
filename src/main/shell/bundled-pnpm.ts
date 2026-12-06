/** 禁止 pnpm 12 因项目 packageManager 声明切换版本；旧 managePackageManagerVersions 已移除。 */
export function withPnpmVersionPin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !['pnpm_config_pm_on_fail', 'pnpm_shim_bypass'].includes(key.toLowerCase())
    )
  )
  return { ...result, pnpm_config_pm_on_fail: 'ignore', PNPM_SHIM_BYPASS: '1' }
}

/**
 * 所有平台前置随包 native pnpm 目录。资源目录不含 node，保留原 PATH 中真实 Node 的顺序；
 * Node carrier 由调用方后置，不能通过此目录替代真实 Node。
 *
 * pnpmBinDir 为空时原样返回 basePath。
 */
export function withBundledPnpmPath(
  basePath: string,
  pnpmBinDir: string | undefined,
  platform: NodeJS.Platform = process.platform
): string {
  if (!pnpmBinDir) return basePath
  const delimiter = platform === 'win32' ? ';' : ':'
  return [...new Set([pnpmBinDir, ...basePath.split(delimiter)].filter(Boolean))].join(delimiter)
}
