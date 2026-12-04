import { isDshPeerName, satisfiesDshPeer } from './peer-compatibility'
import { compareDshVersions } from './version-compare'

interface PluginSemver {
  core: string
  parts: number[]
  prerelease: string[]
}

/** 仅接受完整、无前缀的 SemVer；build metadata 不参与优先级比较。 */
export function pluginSemver(value: unknown): PluginSemver | null {
  if (typeof value !== 'string' || value.length > 256) return null
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      value
    )
  if (!match || match[0] !== value) return null
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (parts.some((part) => !Number.isSafeInteger(part))) return null
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0')))
    return null
  return { core: parts.join('.'), parts, prerelease }
}

/** core 复用现有比较器；预发布标识符按 SemVer 的数字/字典序规则比较。 */
export function comparePluginVersions(a: string, b: string): number {
  const left = pluginSemver(a)
  const right = pluginSemver(b)
  if (!left || !right) throw new Error('Invalid plugin semantic version')
  const core = compareDshVersions(left.core, right.core)
  if (core !== 0) return core
  if (left.prerelease.length === 0 || right.prerelease.length === 0)
    return Number(right.prerelease.length > 0) - Number(left.prerelease.length > 0)
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const x = left.prerelease[index]
    const y = right.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numericX = /^\d+$/.test(x)
    const numericY = /^\d+$/.test(y)
    if (numericX !== numericY) return numericX ? -1 : 1
    if (numericX && x.length !== y.length) return x.length - y.length
    return x < y ? -1 : 1
  }
  return 0
}

function withoutBuild(version: string): string {
  return version.split('+')[0] ?? version
}

/**
 * 只认完整版本的比较、caret/tilde、交集、并集与单独的通配符，不声称支持所有 npm range。
 * 先校验并规范化，再调用现有 peer 判定器；比较器无法准确表达的预发布比较返回 unknown。
 */
export function pluginRangeCompatible(range: unknown, runtime: string): boolean | null {
  if (typeof range !== 'string' || !pluginSemver(runtime)) return null
  if (range.trim() === '') return false
  const target = withoutBuild(runtime)
  const alternatives: string[] = []
  for (const branch of range.trim().split('||')) {
    const normalized = branch.trim().replace(/(>=|<=|>|<|=|\^|~)\s+(?=\d)/g, '$1')
    if (normalized === '') return null
    const comparators: string[] = []
    for (const token of normalized.split(/\s+/)) {
      if (token === '*' || token === 'x' || token === 'X') continue
      const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)
      const version = match?.[2]
      const parsed = pluginSemver(version)
      if (!parsed || version === undefined) return null
      const operator = match?.[1] ?? '='
      if (operator === '^' || operator === '~') {
        const [major = 0, minor = 0, patch = 0] = parsed.parts
        const upper =
          operator === '~'
            ? `${major}.${minor + 1}.0-0`
            : major > 0
              ? `${major + 1}.0.0-0`
              : minor > 0
                ? `0.${minor + 1}.0-0`
                : `0.0.${patch + 1}-0`
        if (!pluginSemver(upper)) return null
        comparators.push(`>=${withoutBuild(version)}`, `<${upper}`)
      } else {
        comparators.push(`${operator}${withoutBuild(version)}`)
      }
    }
    for (const comparator of comparators) {
      const bound = comparator.replace(/^(>=|<=|>|<|=)/, '')
      if (
        Math.sign(compareDshVersions(target, bound)) !==
        Math.sign(comparePluginVersions(target, bound))
      )
        return null
    }
    alternatives.push(comparators.join(' ') || '*')
  }
  return satisfiesDshPeer(alternatives.join(' || '), target)
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** engines.dsh 决定时忽略 peers；否则所有 DSH peer 必须满足，同步保留展示用范围。 */
export function evaluatePluginVersionCompatibility(
  fields: Record<string, unknown>,
  runtime: string
): { compatible: boolean | null; dshPeer: string | null } {
  const unknown = { compatible: null, dshPeer: null }
  if (!pluginSemver(runtime)) return unknown
  const engines = Object.hasOwn(fields, 'engines') ? record(fields.engines) : {}
  if (!engines) return unknown
  if (Object.hasOwn(engines, 'dsh')) {
    return {
      compatible: pluginRangeCompatible(engines.dsh, runtime),
      dshPeer: typeof engines.dsh === 'string' ? engines.dsh : null
    }
  }
  const peers = Object.hasOwn(fields, 'peerDependencies') ? record(fields.peerDependencies) : {}
  if (!peers || Object.values(peers).some((range) => typeof range !== 'string')) return unknown
  const requirements = Object.entries(peers).filter(([name]) => isDshPeerName(name))
  const ranges = [...new Set(requirements.map(([, range]) => String(range)))].sort()
  const results = requirements.map(([, range]) =>
    ['workspace:^', 'workspace:~', 'workspace:*'].includes(String(range))
      ? true
      : pluginRangeCompatible(range, runtime)
  )
  return {
    compatible: results.includes(false) ? false : results.includes(null) ? null : true,
    dshPeer: ranges.length > 0 ? ranges.join(' & ') : null
  }
}
