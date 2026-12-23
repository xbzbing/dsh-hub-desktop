/**
 * dsh 运行时安装器。
 *
 * 按版本把 `@deepseek-ai/dsh` 装进隔离目录 `runtimes/dsh-<version>/`，版本间零干扰；
 * 安装中写 `installing.json` 支持断点恢复；列表来自 npm registry。
 */
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { BUNDLED_PNPM_PACKAGE_MANAGER } from '@shared/bundled-pnpm-version'
import { DSH_VERSION_PATTERN } from '@shared/contracts'
import { redactLine, redactSecret } from '@shared/redact'
import type { CommandResult, CommandRunner } from './exec-file'
import {
  DSH_PACKAGE_NAME,
  pnpmChildEnv,
  pnpmFetchInfo,
  resolvePnpmInvocation,
  runCommand,
  spawnPnpm,
  tailLines,
  type BundledPnpm,
  type PnpmInvocation,
  type PnpmRunner
} from './pnpm-invocation'
import { compareDshVersions } from './version-compare'
import { pluginMessage as t } from './plugin-messages'

export * from './pnpm-invocation'

export interface InstalledRuntime {
  version: string
  /** runtimes/dsh-<version> */
  dir: string
  /** node <entry> —— 即 dsh 的 bin.js */
  entry: string
  /** 安装完成时间（ISO）；来自目录 mtime */
  installedAt: string
}

export interface InstallProgress {
  /** installing = 下载包体与收尾；不提供不可验证的百分比。 */
  phase: 'installing'
  version: string
  detail?: string
}

export interface RuntimeInstallerOptions {
  /** <dataRoot>/runtimes */
  runtimesDir: string
  /** pnpm metadata/store/state 的私有父目录。 */
  cacheDir: string
  registry?: string
  /** 动态获取 registry（每次安装时读取最新设置）；优先级高于静态 registry。 */
  getRegistry?: () => string | undefined
  run?: CommandRunner
  /** 流式运行 pnpm（注入便于测试）；默认 spawnPnpm。 */
  runPnpm?: PnpmRunner
  /** pnpm 调用方式解析（注入便于测试）；默认按平台探测系统 pnpm。 */
  resolvePnpm?: () => Promise<PnpmInvocation | null>
  /**
   * 随包分发的原生 pnpm，优先于系统入口。
   */
  bundledPnpm?: BundledPnpm
  /** 只确认当前私有安装中待运行的依赖脚本；缺失或拒绝时安装失败。 */
  confirmBuildScripts?: (version: string, packages: readonly string[]) => Promise<boolean>
  /** 文件存在性检查（注入便于测试）；默认使用 fs.statSync */
  exists?: (path: string) => boolean
  /** 只读元数据（versions 列表）内存缓存时长；0 = 关闭缓存。默认 60s（注入便于测试）。 */
  metadataTtlMs?: number
}

export interface RuntimeInstaller {
  listAvailableVersions(): Promise<string[]>
  resolveDefaultVersion(): Promise<string>
  listInstalled(): Promise<InstalledRuntime[]>
  isInstalled(version: string): Promise<boolean>
  install(version: string): Promise<InstalledRuntime>
  /**
   * 原子「检查并安装」：同一版本只会安装一次 —— 并发调用（多实例同时首次启动）
   * 会在队列里串行，后来者直接复用已完成的安装结果。
   */
  ensureInstalled(
    version: string,
    onProgress?: (progress: InstallProgress) => void
  ): Promise<InstalledRuntime>
  resolveEntry(version: string): string
  /** 安装中断标记（installing.json）是否残留 */
  hasIncompleteInstall(version: string): Promise<boolean>
  /** registry 上的最大版本（dist-tags.latest 可能滞后于新发布，按版本比较取最大）。 */
  resolveLatestVersion(): Promise<string>
  /**
   * 应用退出时调用：终止在飞的 pnpm 安装子进程，避免退出后仍在后台下载。
   * **一次性、不可逆**：内部 AbortController 一旦 abort 便永久失效，此后所有安装/查询都会立即
   * 以「已取消」失败。仅供退出路径调用，不是可反复使用的幂等清理。
   */
  dispose(): void
}

/** 已安装版本列表；读取失败按「没有已装版本」处理，来源决策会回落到 PATH 实测。 */
export async function listInstalledVersions(installer: RuntimeInstaller): Promise<string[]> {
  try {
    return (await installer.listInstalled()).map((item) => item.version)
  } catch {
    return []
  }
}

const INSTALLING_MARKER = 'installing.json'
const WORKSPACE_POLICY = 'pnpm-workspace.yaml'
const APPROVAL_PROOF = 'build-approval.json'

/**
 * 拒绝无法核验的恢复证据。日志只带固定类别，便于在不泄露路径和包内容的前提下
 * 定位「为什么不能自动恢复」；用户可见文案仍由调用方统一给出。
 */
function recoveryRejected(reason: string): never {
  console.error(`[runtime-installer] pending recovery rejected: ${reason}`)
  throw new Error(t('main.runtime.pendingRecoveryInvalid'))
}
interface RuntimeWorkspacePolicy {
  packages: ['.']
  allowBuilds: Record<string, true>
}
interface RuntimeWorkspaceSnapshot {
  policy: RuntimeWorkspacePolicy
  raw?: string
  releaseAge?: { path: string; raw: string }
}

const releaseAgePath = (registryHash: string): string => `./pnpm-release-age-${registryHash}.yaml`

function sameWorkspace(a: RuntimeWorkspaceSnapshot, b: RuntimeWorkspaceSnapshot): boolean {
  return a.raw === b.raw && a.releaseAge?.raw === b.releaseAge?.raw
}
interface InstallRecoveryProof {
  schema: 1
  root: string
  registryHash: string
  lockfileHash: string
  modulesHash: string
}
interface NativePendingState {
  pending: string[]
  lockfileHash: string
  modulesHash: string
}
interface RegistrySnapshot {
  base: string
  hash: string
  args: string[]
}
interface BuildApprovalProof {
  schema: 1
  root: string
  registryHash: string
  workspaceHash: string
  identities: string[]
}
interface LifecycleIdentity {
  id: string
  peers: LifecycleIdentity[]
}

function workspaceFingerprint(policy: RuntimeWorkspacePolicy): string {
  return fingerprint(
    JSON.stringify({
      packages: ['.'],
      allowBuilds: Object.fromEntries(
        Object.keys(policy.allowBuilds)
          .sort()
          .map((id) => [id, true])
      )
    })
  )
}

function lifecycleIdentity(value: unknown): LifecycleIdentity | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  let offset = 0,
    nodes = 0
  const parse = (depth: number): LifecycleIdentity => {
    if (depth > 16 || ++nodes > 64) throw new Error('invalid lifecycle identity')
    const start = offset
    while (offset < value.length && !['(', ')'].includes(value[offset]!)) offset++
    const id = buildPackageIdentity(value.slice(start, offset))
    const peers: LifecycleIdentity[] = []
    while (value[offset] === '(') {
      offset++
      peers.push(parse(depth + 1))
      if (value[offset++] !== ')') throw new Error('invalid lifecycle identity')
    }
    return { id, peers }
  }
  try {
    const identity = parse(0)
    return offset === value.length ? identity : null
  } catch {
    return null
  }
}

function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** 统一分隔符并去掉末尾分隔符；Windows 忽略大小写。 */
function normalizePath(value: string): string {
  const unified = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

/**
 * 同一路径的跨平台比较：先归一化再整串比较，不做前缀或模糊匹配。
 */
function samePath(left: string, right: string): boolean {
  return normalizePath(left) === normalizePath(right)
}

/**
 * 虚拟库必须落在本运行时私有的默认位置 `node_modules/.pnpm`。
 * pnpm 会按平台记录相对或绝对写法，这里把三种写法归一到同一目标后整串比较。
 */
export function isPrivateVirtualStoreDir(value: unknown, dir: string): boolean {
  if (typeof value !== 'string' || value === '' || value.length > 1024) return false
  const project = `${normalizePath(dir)}/`
  const expected = `${project}node_modules/.pnpm`
  const recorded = value.replace(/\\/g, '/')
  const absolute = /^(?:[A-Za-z]:)?\//.test(recorded)
    ? recorded
    : [`${project}${recorded}`, `${project}node_modules/${recorded}`]
  const candidates = typeof absolute === 'string' ? [absolute] : absolute
  return candidates.some((candidate) => normalizePath(candidate) === expected)
}

function recoveryFromMarker(raw: string | null, version: string): InstallRecoveryProof | null {
  if (!raw) return null
  try {
    const marker = JSON.parse(raw) as Record<string, unknown>
    const proof = marker.recovery as Record<string, unknown> | undefined
    if (
      marker.version !== version ||
      !Number.isSafeInteger(marker.pid) ||
      Number(marker.pid) <= 0 ||
      typeof marker.startedAt !== 'string' ||
      !proof ||
      typeof proof !== 'object' ||
      Array.isArray(proof) ||
      Object.keys(proof).length !== 5 ||
      proof.schema !== 1 ||
      typeof proof.root !== 'string' ||
      !['registryHash', 'lockfileHash', 'modulesHash'].every(
        (key) => typeof proof[key] === 'string' && /^[a-f0-9]{64}$/.test(proof[key])
      )
    )
      return null
    if (raw.trim() !== JSON.stringify(marker, null, 2)) return null
    return proof as unknown as InstallRecoveryProof
  } catch {
    return null
  }
}

export function runtimeDirFor(runtimesDir: string, version: string): string {
  assertVersion(version)
  return join(runtimesDir, `dsh-${version}`)
}

export function runtimeEntryFor(runtimesDir: string, version: string): string {
  return join(
    runtimeDirFor(runtimesDir, version),
    'node_modules',
    DSH_PACKAGE_NAME,
    'lib',
    'bin.js'
  )
}

function assertVersion(version: string): void {
  if (!DSH_VERSION_PATTERN.test(version) || !isExactSemver(version)) {
    throw new Error(t('main.runtime.invalidVersion', { version: safeText(version) }))
  }
}

function safeText(text: string): string {
  return redactSecret(redactLine(text))
}

function jsonEvent(line: string, maxLength = 65_536): Record<string, unknown> | null {
  if (line.length > maxLength) return null
  try {
    const value: unknown = JSON.parse(line)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function commandFailure(result: CommandResult): string {
  const output = `${result.stdout}\n${result.stderr}`
  const errors = output.split(/\r?\n/).flatMap((line) => {
    const event = jsonEvent(line)
    if (!event || event.level !== 'error') return []
    const err =
      event.err && typeof event.err === 'object' ? (event.err as Record<string, unknown>) : {}
    return [
      typeof err.message === 'string'
        ? err.message
        : typeof event.message === 'string'
          ? event.message
          : typeof event.code === 'string'
            ? event.code
            : 'pnpm error'
    ]
  })
  return (
    safeText(tailLines(errors.length ? errors.join('\n') : output, 20)).slice(0, 8_192) ||
    `exit ${result.code}`
  )
}

/** 拒绝写穿符号链接；现存目标还必须属于当前用户。 */
async function assertPlainPath(path: string): Promise<void> {
  let current = resolve(path)
  while (true) {
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (info?.isSymbolicLink()) throw new Error(t('main.runtime.pathSymlinkDenied'))
    if (
      current === resolve(path) &&
      info &&
      typeof process.getuid === 'function' &&
      info.uid !== process.getuid()
    ) {
      throw new Error(t('main.runtime.pathOwnerMismatch'))
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/** 仅 registry 包的精确 semver 标识能获得授权。 */
function buildPackageIdentity(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512)
    throw new Error(t('main.runtime.pendingBuildsInvalid'))
  const separator = value.indexOf('@', value.startsWith('@') ? 1 : 0)
  const name = separator < 0 ? value : value.slice(0, separator)
  const version = separator < 0 ? undefined : value.slice(separator + 1)
  if (
    name.length > 214 ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) ||
    ['__proto__', 'prototype', 'constructor', 'node_modules', 'favicon.ico'].includes(name) ||
    version === undefined ||
    (version !== undefined && !isExactSemver(version))
  )
    throw new Error(t('main.runtime.pendingBuildsInvalid'))
  return value
}

function isExactSemver(version: string): boolean {
  if (version.length > 128) return false
  const match =
    /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      version
    )
  return match !== null && !(match[1]?.split('.').some((part) => /^0[0-9]+$/.test(part)) ?? false)
}

export function createRuntimeInstaller(options: RuntimeInstallerOptions): RuntimeInstaller {
  const run = options.run ?? runCommand
  const runPnpm = options.runPnpm ?? spawnPnpm
  const resolvePnpm =
    options.resolvePnpm ??
    (() => resolvePnpmInvocation(run, options.exists, options.bundledPnpm ?? null))

  /** 解析当前生效的 registry：动态回调优先，其次静态配置。 */
  function currentRegistry(): string | undefined {
    return options.getRegistry?.() ?? options.registry
  }
  function registryArgs(): string[] {
    const r = currentRegistry()
    return r ? ['--registry', r] : []
  }

  // 同名目录的安装必须串行(双实例并发启动会撞同一 runtimes/dsh-<v> 目录)
  let installChain: Promise<unknown> = Promise.resolve()
  function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
    const next = installChain.then(task, task)
    installChain = next.catch(() => undefined)
    return next
  }

  // 退出信号终止在飞的子进程，也阻止排队任务继续写入。
  const abortController = new AbortController()
  function assertActive(): void {
    if (abortController.signal.aborted) throw new Error(t('main.runtime.pnpmCancelled'))
  }

  // 只读元数据（versions/dist-tags）走独立串行链：不排在长安装后面 —— 否则安装进行中
  // 触发的「检查更新 / 版本列表」要等安装结束才返回。查询使用独立 metadata 缓存。
  let metadataChain: Promise<unknown> = Promise.resolve()
  function enqueueMetadata<T>(task: () => Promise<T>): Promise<T> {
    const next = metadataChain.then(task, task)
    metadataChain = next.catch(() => undefined)
    return next
  }

  /** versions 列表内存缓存：同一 registry 在 TTL 内直接复用（切镜像自动失效）。 */
  const metadataTtlMs = options.metadataTtlMs ?? 60_000
  let versionsCache: { registry: string; at: number; versions: string[] } | null = null
  async function cachedVersions(): Promise<string[]> {
    assertActive()
    const registry = currentRegistry() ?? ''
    const hit = versionsCache
    if (hit && hit.registry === registry && Date.now() - hit.at < metadataTtlMs) {
      return [...hit.versions]
    }
    const versions = await unsafeListAvailableVersions()
    versionsCache = { registry, at: Date.now(), versions }
    return [...versions]
  }

  let invocationPromise: Promise<PnpmInvocation | null> | undefined
  async function getPnpmInvocation(): Promise<PnpmInvocation> {
    assertActive()
    const pnpm = await (invocationPromise ??= resolvePnpm())
    assertActive()
    if (pnpm === null) throw new Error(t('main.runtime.pnpmUnavailable'))
    return pnpm
  }

  function cacheArgs(): string[] {
    return [
      `--config.store-dir=${join(options.cacheDir, 'store')}`,
      `--config.cache-dir=${join(options.cacheDir, 'metadata')}`,
      `--config.state-dir=${join(options.cacheDir, 'state')}`
    ]
  }
  function childEnv(pnpm: PnpmInvocation): NodeJS.ProcessEnv {
    return pnpmChildEnv(pnpm, {
      CI: 'true',
      npm_config_cache: join(options.cacheDir, 'metadata'),
      npm_config_cache_dir: join(options.cacheDir, 'metadata'),
      npm_config_store_dir: join(options.cacheDir, 'store'),
      npm_config_state_dir: join(options.cacheDir, 'state')
    })
  }
  /** 只投影 effective routing；scopes 逐项 pin，默认 prefix 固定，未知策略拒绝。 */
  async function effectiveInstallRegistries(pnpm: PnpmInvocation): Promise<RegistrySnapshot> {
    assertActive()
    try {
      const selected = currentRegistry()
      const result = await run(
        pnpm.command,
        [
          ...pnpm.prefixArgs,
          'config',
          'get',
          'registries',
          '--json',
          '--ignore-workspace',
          '--config.ignore-pnpmfile=true',
          '--config.loglevel=info',
          ...cacheArgs(),
          ...(selected ? [`--config.registry=${selected}`] : [])
        ],
        { env: childEnv(pnpm), signal: abortController.signal }
      )
      assertActive()
      if (result.code !== 0 || Buffer.byteLength(result.stdout) > 262_144)
        throw new Error(t('main.runtime.pendingRecoveryInvalid'))
      const parsed: unknown = JSON.parse(result.stdout)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(t('main.runtime.pendingRecoveryInvalid'))
      const entries = Object.entries(parsed)
      if (!entries.length || entries.length > 64)
        throw new Error(t('main.runtime.pendingRecoveryInvalid'))
      const scopes = new Set<string>(),
        prefixes = new Set<string>(),
        urls = new Set<string>()
      const normalized: Array<[string, { scopes?: string[]; prefix?: string }]> = []
      let base = ''
      for (const [rawUrl, rawRoute] of entries) {
        if (
          rawUrl.length > 2048 ||
          !rawRoute ||
          typeof rawRoute !== 'object' ||
          Array.isArray(rawRoute)
        )
          throw new Error(t('main.runtime.pendingRecoveryInvalid'))
        const url = new URL(rawUrl).href
        if (!/^https?:\/\//.test(url) || urls.has(url))
          throw new Error(t('main.runtime.pendingRecoveryInvalid'))
        urls.add(url)
        const route = rawRoute as Record<string, unknown>
        if (
          !Object.keys(route).length ||
          Object.keys(route).some((key) => !['scopes', 'prefix'].includes(key))
        )
          throw new Error(t('main.runtime.pendingRecoveryInvalid'))
        const clean: { scopes?: string[]; prefix?: string } = {}
        if (route.scopes !== undefined) {
          if (!Array.isArray(route.scopes) || !route.scopes.length || route.scopes.length > 256)
            throw new Error(t('main.runtime.pendingRecoveryInvalid'))
          clean.scopes = route.scopes
            .map((scope: unknown) => {
              if (
                typeof scope !== 'string' ||
                scope.length > 215 ||
                !/^@(?:[a-z0-9][a-z0-9._-]*)?$/.test(scope) ||
                scopes.has(scope)
              )
                throw new Error(t('main.runtime.pendingRecoveryInvalid'))
              scopes.add(scope)
              if (scope === '@') base = url
              return scope
            })
            .sort()
        }
        if (route.prefix !== undefined) {
          const allowed: Record<string, string> = {
            gh: 'https://npm.pkg.github.com/',
            npmjs: 'https://registry.npmjs.org/'
          }
          if (
            typeof route.prefix !== 'string' ||
            !Object.hasOwn(allowed, route.prefix) ||
            allowed[route.prefix] !== url ||
            prefixes.has(route.prefix)
          )
            throw new Error(t('main.runtime.pendingRecoveryInvalid'))
          prefixes.add(route.prefix)
          clean.prefix = route.prefix
        }
        normalized.push([url, clean])
      }
      if (!base || prefixes.size !== 2 || (selected && new URL(selected).href !== base))
        throw new Error(t('main.runtime.pendingRecoveryInvalid'))
      normalized.sort(([a], [b]) => a.localeCompare(b))
      const args = ['--registry', base, `--config.registry=${base}`]
      for (const [url, route] of normalized)
        for (const scope of route.scopes ?? [])
          if (scope !== '@') args.push(`--config.${scope}:registry=${url}`)
      return { base, hash: fingerprint(JSON.stringify(normalized)), args }
    } catch (error) {
      recoveryRejected(
        error instanceof Error && error.message === t('main.runtime.pendingRecoveryInvalid')
          ? 'registry-routes'
          : 'registry-config'
      )
    }
  }
  async function pnpmView(args: string[]): Promise<CommandResult> {
    const pnpm = await getPnpmInvocation()
    await assertCachePaths()
    try {
      return await run(
        pnpm.command,
        [
          ...pnpm.prefixArgs,
          'view',
          DSH_PACKAGE_NAME,
          ...args,
          '--ignore-workspace',
          '--config.ignore-pnpmfile=true',
          ...cacheArgs(),
          ...registryArgs()
        ],
        { env: childEnv(pnpm), signal: abortController.signal }
      )
    } catch (error) {
      throw new Error(safeText(error instanceof Error ? error.message : String(error)), {
        cause: error
      })
    }
  }

  async function assertCachePaths(): Promise<void> {
    await assertPlainPath(options.cacheDir)
    for (const name of ['metadata', 'store', 'state'])
      await assertPlainPath(join(options.cacheDir, name))
  }

  /** 内部实现(不入队):供已持有队列的任务调用,避免嵌套自锁 */
  async function unsafeListAvailableVersions(): Promise<string[]> {
    const result = await pnpmView(['versions', '--json'])
    if (result.code !== 0) {
      throw new Error(t('main.runtime.versionsFailed', { reason: commandFailure(result) }))
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout || '[]')
    } catch {
      throw new Error(t('main.runtime.versionsResponseInvalid'))
    }
    const list = Array.isArray(parsed) ? parsed : []
    return list
      .filter((item): item is string => typeof item === 'string')
      .filter((v) => DSH_VERSION_PATTERN.test(v) && isExactSemver(v))
  }

  async function unsafeResolveDefaultVersion(): Promise<string> {
    const result = await pnpmView(['dist-tags', '--json'])
    if (result.code === 0) {
      let tags: unknown
      try {
        tags = JSON.parse(result.stdout || '{}')
      } catch {
        throw new Error(t('main.runtime.distTagsResponseInvalid'))
      }
      const latest =
        tags && typeof tags === 'object' ? (tags as Record<string, unknown>)['latest'] : undefined
      if (typeof latest === 'string' && DSH_VERSION_PATTERN.test(latest) && isExactSemver(latest))
        return latest
    }
    const versions = await cachedVersions()
    if (versions.length === 0) throw new Error(t('main.runtime.noVersions'))
    return versions[versions.length - 1] as string
  }

  /** 两条输出流的 NDJSON 都是外部输入；进度按就绪包去重，忽略脚本不能当作成功。 */
  async function runPnpmCommand(
    pnpm: PnpmInvocation,
    args: string[],
    version: string,
    onProgress?: (progress: InstallProgress) => void
  ): Promise<{ pending: string[]; completed: Set<string>; ignoredError: boolean }> {
    assertActive()
    const downloadedPaths = new Set<string>()
    const pending = new Set<string>()
    const completed = new Set<string>()
    const lifecycle = new Map<
      string,
      { identity: LifecycleIdentity; depPath: string; wd: string; stage: string }
    >()
    const failedBuilds = new Set<string>()
    const errorCodes = new Set<unknown>()
    let invalidPending = false
    const onLine = (line: string): void => {
      if (line.length > 65_536) {
        // pnpm 在单条通知中列出所有本次年龄排除项；不能把通知当待审批证据。
        const event = jsonEvent(line, 2_097_152)
        if (
          event?.name !== 'pnpm' ||
          event.level !== 'info' ||
          typeof event.message !== 'string' ||
          !/^Added \d+ entr(?:y|ies) to minimumReleaseAgeExclude in pnpm-workspace\.yaml/.test(
            event.message
          )
        )
          invalidPending = true
        return
      }
      const info = pnpmFetchInfo(line)
      if (info && !downloadedPaths.has(info.path)) {
        downloadedPaths.add(info.path)
        onProgress?.({
          phase: 'installing',
          version,
          detail: safeText(
            t('main.runtime.dependencyDownload', { count: downloadedPaths.size, path: info.path })
          )
        })
      }
      const event = jsonEvent(line)
      if (!event) {
        if (line.includes('pnpm:ignored-scripts')) invalidPending = true
        return
      }
      if (event.level === 'error') errorCodes.add(event.code)
      if (event.name === 'pnpm:ignored-scripts') {
        if (!Array.isArray(event.packageNames) || event.packageNames.length > 256) {
          invalidPending = true
          return
        }
        for (const value of event.packageNames) {
          try {
            pending.add(buildPackageIdentity(value))
          } catch {
            invalidPending = true
          }
        }
        if (pending.size > 256) invalidPending = true
      }
      if (
        event.name === 'pnpm:lifecycle' &&
        event.exitCode === 0 &&
        ['preinstall', 'install', 'postinstall'].includes(String(event.stage))
      ) {
        const identity = lifecycleIdentity(event.depPath)
        if (identity && typeof event.wd === 'string' && event.wd.length <= 4096)
          lifecycle.set(`${event.depPath}\0${event.wd}\0${event.stage}`, {
            identity,
            depPath: String(event.depPath),
            wd: event.wd,
            stage: String(event.stage)
          })
        if (lifecycle.size > 4096) invalidPending = true
      }
      if (
        event.name === 'pnpm:lifecycle' &&
        typeof event.exitCode === 'number' &&
        event.exitCode !== 0
      ) {
        failedBuilds.add(safeText(String(event.depPath)))
      }
    }
    let result: CommandResult
    try {
      result =
        onProgress || options.runPnpm || !options.run
          ? await runPnpm(pnpm, args, {
              env: childEnv(pnpm),
              signal: abortController.signal,
              onLine
            })
          : await run(pnpm.command, [...pnpm.prefixArgs, ...args], {
              env: childEnv(pnpm),
              signal: abortController.signal
            })
    } catch (error) {
      throw new Error(safeText(error instanceof Error ? error.message : String(error)), {
        cause: error
      })
    }
    assertActive()
    for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/)) onLine(line)
    if (invalidPending) throw new Error(t('main.runtime.pendingBuildsInvalid'))
    if (failedBuilds.size)
      throw new Error(
        t('main.runtime.dependencyBuildFailed', { packageName: DSH_PACKAGE_NAME, version })
      )
    if (
      (result.code !== 0 || errorCodes.size > 0) &&
      !(errorCodes.size === 1 && errorCodes.has('ERR_PNPM_IGNORED_BUILDS'))
    ) {
      throw new Error(
        t('main.runtime.installFailed', {
          packageName: DSH_PACKAGE_NAME,
          version,
          code: result.code,
          reason: commandFailure(result)
        })
      )
    }
    for (const evidence of lifecycle.values())
      if (await validateLifecycleEvidence(version, evidence)) completed.add(evidence.identity.id)
    return {
      pending: [...pending].sort(),
      completed,
      ignoredError: errorCodes.has('ERR_PNPM_IGNORED_BUILDS')
    }
  }

  return {
    listAvailableVersions(): Promise<string[]> {
      return enqueueMetadata(cachedVersions)
    },

    resolveDefaultVersion(): Promise<string> {
      return enqueueMetadata(() => unsafeResolveDefaultVersion())
    },

    resolveLatestVersion(): Promise<string> {
      return enqueueMetadata(async () => {
        const versions = await cachedVersions()
        if (versions.length === 0) throw new Error(t('main.runtime.noVersions'))
        // dist-tags.latest 可能滞后于 alpha/next 渠道的新发布，取版本列表最大值。
        return [...versions].sort(compareDshVersions).at(-1) ?? versions[versions.length - 1]!
      })
    },

    async listInstalled(): Promise<InstalledRuntime[]> {
      assertActive()
      let names: string[]
      try {
        names = await readdir(options.runtimesDir)
      } catch {
        return []
      }
      const installed: InstalledRuntime[] = []
      for (const name of names) {
        if (!name.startsWith('dsh-')) continue
        const version = name.slice('dsh-'.length)
        if (!DSH_VERSION_PATTERN.test(version) || !isExactSemver(version)) continue
        if (!(await unsafeIsInstalled(version))) continue
        const stats = await stat(join(options.runtimesDir, name)).catch(() => null)
        installed.push({
          version,
          dir: runtimeDirFor(options.runtimesDir, version),
          entry: runtimeEntryFor(options.runtimesDir, version),
          installedAt: (stats?.mtime ?? new Date(0)).toISOString()
        })
      }
      return installed.sort((a, b) => a.version.localeCompare(b.version))
    },

    isInstalled(version: string): Promise<boolean> {
      // 走同一串行队列:等待可能在飞的安装结束,避免误判「未安装」而重复安装
      return enqueueSerial(() => unsafeIsInstalled(version))
    },

    resolveEntry(version: string): string {
      return runtimeEntryFor(options.runtimesDir, version)
    },

    hasIncompleteInstall(version: string): Promise<boolean> {
      assertVersion(version)
      return hasIncompleteInstallMarker(version)
    },

    install(version: string): Promise<InstalledRuntime> {
      return enqueueSerial(() => doInstall(version))
    },

    ensureInstalled(
      version: string,
      onProgress?: (progress: InstallProgress) => void
    ): Promise<InstalledRuntime> {
      return enqueueSerial(async () => {
        assertVersion(version)
        if (!(await unsafeIsInstalled(version))) return doInstall(version, onProgress)
        const dir = runtimeDirFor(options.runtimesDir, version)
        const stats = await stat(dir)
        return {
          version,
          dir,
          entry: runtimeEntryFor(options.runtimesDir, version),
          installedAt: stats.mtime.toISOString()
        }
      })
    },

    dispose(): void {
      abortController.abort()
    }
  }

  async function unsafeIsInstalled(version: string): Promise<boolean> {
    assertVersion(version)
    assertActive()
    if (await hasIncompleteInstallMarker(version)) return false
    try {
      await assertPrivateEntry(version)
      return true
    } catch {
      return false
    }
  }

  async function hasIncompleteInstallMarker(version: string): Promise<boolean> {
    try {
      await stat(join(runtimeDirFor(options.runtimesDir, version), INSTALLING_MARKER))
      return true
    } catch {
      return false
    }
  }

  async function assertPrivateEntry(version: string): Promise<void> {
    const dir = runtimeDirFor(options.runtimesDir, version)
    await assertPlainPath(dir)
    const entry = await realpath(runtimeEntryFor(options.runtimesDir, version))
    const inside = relative(await realpath(dir), entry)
    if (
      inside === '' ||
      inside === '..' ||
      inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
      isAbsolute(inside) ||
      !(await stat(entry)).isFile()
    ) {
      throw new Error(t('main.runtime.entryOutsidePrivate'))
    }
    const manifest = await readPackageManifest(dir, join(dirname(dirname(entry)), 'package.json'))
    if (manifest.name !== DSH_PACKAGE_NAME || manifest.version !== version)
      throw new Error(t('main.runtime.packageIdentityMismatch'))
  }

  async function readOwnedText(path: string, maxBytes: number): Promise<string | null> {
    await assertPlainPath(path)
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) return null
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes)
      throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    const raw = await readFile(path, 'utf8')
    if (Buffer.byteLength(raw) > maxBytes) throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    return raw
  }

  async function readPackageManifest(dir: string, path: string): Promise<Record<string, unknown>> {
    const resolved = await realpath(path)
    const inside = relative(await realpath(dir), resolved)
    if (
      inside === '' ||
      inside === '..' ||
      inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
      isAbsolute(inside)
    )
      throw new Error(t('main.runtime.packageIdentityMismatch'))
    const info = await stat(resolved)
    if (
      !info.isFile() ||
      info.size > 1_048_576 ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid())
    )
      throw new Error(t('main.runtime.packageIdentityMismatch'))
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(resolved, 'utf8'))
    } catch {
      throw new Error(t('main.runtime.packageIdentityMismatch'))
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error(t('main.runtime.packageIdentityMismatch'))
    return parsed as Record<string, unknown>
  }

  async function nativePendingState(version: string): Promise<NativePendingState | null> {
    const dir = runtimeDirFor(options.runtimesDir, version)
    const modulesRaw = await readOwnedText(join(dir, 'node_modules', '.modules.yaml'), 1_048_576)
    const lockRaw = await readOwnedText(join(dir, 'pnpm-lock.yaml'), 4_194_304)
    if (modulesRaw === null || lockRaw === null) {
      console.error('[runtime-installer] pending recovery rejected: modules-or-lock-missing')
      return null
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(modulesRaw)
    } catch {
      recoveryRejected('modules-unparsable')
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      modulesRaw.trim() !== JSON.stringify(parsed, null, 2)
    )
      recoveryRejected('modules-shape')
    const modules = parsed as Record<string, unknown>
    if (
      modules.packageManager !== BUNDLED_PNPM_PACKAGE_MANAGER &&
      modules.packageManager !== 'pnpm@12.29.0' &&
      modules.packageManager !== 'pnpm@12.26.0'
    )
      recoveryRejected('modules-package-manager')
    if (modules.layoutVersion !== 5) recoveryRejected('modules-layout-version')
    if (modules.nodeLinker !== 'isolated') recoveryRejected('modules-node-linker')
    // pnpm 按平台拼写记录虚拟库位置；只接受私有安装根内的默认 node_modules/.pnpm。
    if (!isPrivateVirtualStoreDir(modules.virtualStoreDir, dir))
      recoveryRejected('modules-virtual-store-dir')
    if (
      typeof modules.storeDir !== 'string' ||
      !samePath(modules.storeDir, await realpath(join(options.cacheDir, 'store', 'v11')))
    )
      recoveryRejected('modules-store-dir')
    if (!Array.isArray(modules.ignoredBuilds) || modules.ignoredBuilds.length > 256)
      recoveryRejected('modules-ignored-builds')
    if (!Array.isArray(modules.pendingBuilds) || modules.pendingBuilds.length > 256)
      recoveryRejected('modules-pending-builds')
    const pending = modules.ignoredBuilds.map(buildPackageIdentity).sort()
    if (new Set(pending).size !== pending.length) recoveryRejected('modules-pending-duplicate')
    const workspace = await readWorkspacePolicy(dir)
    const ordered = (value: unknown): string =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : ''
    if (ordered(modules.allowBuilds) !== ordered(workspace.policy.allowBuilds))
      recoveryRejected('modules-allow-builds')
    await assertPrivateEntry(version)
    const locked = new Set<string>()
    let inPackages = false
    for (const line of lockRaw.split(/\r?\n/)) {
      if (line === 'packages:') {
        inPackages = true
        continue
      }
      if (!inPackages) continue
      if (/^[A-Za-z][A-Za-z0-9_-]*:/.test(line)) break
      const match = /^ {2}(?:'([^']+)'|"([^"]+)"|([^'"\s][^:]*)):\s*$/.exec(line)
      if (!match) continue
      try {
        locked.add(buildPackageIdentity(match[1] ?? match[2] ?? match[3]))
      } catch {
        /* 非 registry 快照不作为恢复证据。 */
      }
    }
    if (!locked.has(`${DSH_PACKAGE_NAME}@${version}`)) recoveryRejected('lock-dsh-missing')
    if (pending.some((identity) => !locked.has(identity))) recoveryRejected('lock-pending-missing')
    const virtual = join(dir, 'node_modules', '.pnpm')
    await assertPlainPath(virtual)
    const folders = await readdir(virtual)
    if (folders.length > 4096) recoveryRejected('virtual-store-oversized')
    for (const identity of pending) {
      const split = identity.lastIndexOf('@')
      const name = identity.slice(0, split)
      const packageVersion = identity.slice(split + 1)
      let matched = 0
      for (const folder of folders) {
        assertActive()
        const packageRoot = join(virtual, folder, 'node_modules', name)
        const owner = await lstat(packageRoot).catch((error: NodeJS.ErrnoException) => {
          if (['ENOENT', 'ENOTDIR'].includes(error.code ?? '')) return null
          throw error
        })
        if (!owner || !owner.isDirectory() || owner.isSymbolicLink()) continue
        const manifest = await readPackageManifest(dir, join(packageRoot, 'package.json'))
        if (manifest.name !== name || manifest.version !== packageVersion) continue
        if (++matched > 32) recoveryRejected('candidate-ambiguous')
        const scripts = manifest.scripts as Record<string, unknown> | undefined
        const scripted =
          scripts &&
          typeof scripts === 'object' &&
          ['preinstall', 'install', 'postinstall'].some(
            (stage) => typeof scripts[stage] === 'string' && scripts[stage] !== ''
          )
        const binding = await lstat(join(packageRoot, 'binding.gyp')).catch(() => null)
        if (!scripted && (!binding?.isFile() || binding.isSymbolicLink()))
          recoveryRejected('candidate-without-scripts')
      }
      if (!matched) recoveryRejected('candidate-missing')
    }
    return { pending, lockfileHash: fingerprint(lockRaw), modulesHash: fingerprint(modulesRaw) }
  }

  async function validateLifecycleEvidence(
    version: string,
    evidence: { identity: LifecycleIdentity; depPath: string; wd: string; stage: string }
  ): Promise<boolean> {
    try {
      const dir = runtimeDirFor(options.runtimesDir, version)
      if (!isAbsolute(evidence.wd) || (await realpath(evidence.wd)) !== resolve(evidence.wd))
        return false
      const owner = await lstat(evidence.wd)
      if (!owner.isDirectory() || owner.isSymbolicLink()) return false
      const peerClosure = new Map<string, LifecycleIdentity>()
      const ambiguousPeers = new Set<string>()
      const collectPeers = (node: LifecycleIdentity): void => {
        for (const peer of node.peers) {
          const peerName = peer.id.slice(0, peer.id.lastIndexOf('@'))
          const known = peerClosure.get(peerName)
          if (known === undefined) peerClosure.set(peerName, peer)
          else if (known.id !== peer.id) ambiguousPeers.add(peerName)
          collectPeers(peer)
        }
      }
      collectPeers(evidence.identity)
      const verifyNode = async (
        node: LifecycleIdentity,
        packageRoot: string,
        root: boolean
      ): Promise<Record<string, unknown>> => {
        const split = node.id.lastIndexOf('@'),
          name = node.id.slice(0, split),
          packageVersion = node.id.slice(split + 1)
        const manifest = await readPackageManifest(dir, join(packageRoot, 'package.json'))
        if (manifest.name !== name || manifest.version !== packageVersion)
          throw new Error(t('main.runtime.packageIdentityMismatch'))
        let moduleRoot = packageRoot
        for (const part of name.split('/')) {
          void part
          moduleRoot = dirname(moduleRoot)
        }
        // pnpm 会平铺传递 peer，也可能在嵌套节点省略已由整体上下文提供的 peer；
        // 只有 manifest 声明的直接 peer 才链接在当前包的 node_modules。
        const declared = new Set<string>()
        const optional = new Set<string>()
        const peerDependencies = manifest.peerDependencies
        if (
          peerDependencies &&
          typeof peerDependencies === 'object' &&
          !Array.isArray(peerDependencies)
        )
          for (const peerName of Object.keys(peerDependencies)) declared.add(peerName)
        const peerMeta = manifest.peerDependenciesMeta
        if (peerMeta && typeof peerMeta === 'object' && !Array.isArray(peerMeta))
          for (const [peerName, value] of Object.entries(peerMeta))
            if (
              value &&
              typeof value === 'object' &&
              !Array.isArray(value) &&
              (value as Record<string, unknown>).optional === true
            )
              optional.add(peerName)
        const directPeers = new Map<string, LifecycleIdentity>()
        for (const peer of node.peers) {
          const peerName = peer.id.slice(0, peer.id.lastIndexOf('@'))
          if (!declared.has(peerName)) continue
          if (directPeers.has(peerName)) throw new Error(t('main.runtime.packageIdentityMismatch'))
          directPeers.set(peerName, peer)
        }
        for (const peerName of declared) {
          if (directPeers.has(peerName) || optional.has(peerName)) continue
          const resolved = peerClosure.get(peerName)
          if (root || !resolved || ambiguousPeers.has(peerName))
            throw new Error(t('main.runtime.packageIdentityMismatch'))
          directPeers.set(peerName, resolved)
        }
        for (const [peerName, peer] of directPeers) {
          await verifyNode(peer, await realpath(join(moduleRoot, peerName)), false)
        }
        return manifest
      }
      const manifest = await verifyNode(evidence.identity, evidence.wd, true)
      const scripts = manifest.scripts as Record<string, unknown> | undefined
      const binding = await lstat(join(evidence.wd, 'binding.gyp')).catch(() => null)
      if (
        !(
          scripts &&
          typeof scripts[evidence.stage] === 'string' &&
          scripts[evidence.stage] !== ''
        ) &&
        !(evidence.stage === 'install' && binding?.isFile() && !binding.isSymbolicLink())
      )
        return false
      if (evidence.identity.peers.length) {
        const lock = await readOwnedText(join(dir, 'pnpm-lock.yaml'), 4_194_304)
        if (!lock) return false
        let inSnapshots = false,
          found = false
        for (const line of lock.split(/\r?\n/)) {
          if (line === 'snapshots:') {
            inSnapshots = true
            continue
          }
          if (!inSnapshots) continue
          if (/^[A-Za-z][A-Za-z0-9_-]*:/.test(line)) break
          const match = /^ {2}(?:'([^']+)'|"([^"]+)"|([^'"\s][^:]*)):\s*(?:\{\})?\s*$/.exec(line)
          if (match && (match[1] ?? match[2] ?? match[3]) === evidence.depPath) found = true
        }
        if (!found) return false
      }
      return true
    } catch {
      return false
    }
  }

  async function privateManifest(dir: string): Promise<Record<string, unknown>> {
    const path = join(dir, 'package.json')
    await assertPlainPath(path)
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) return { private: true }
    if (!info.isFile() || info.nlink !== 1 || info.size > 1_048_576)
      throw new Error(t('main.runtime.manifestInvalid'))
    let manifest: unknown
    try {
      manifest = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      throw new Error(t('main.runtime.manifestInvalid'))
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
      throw new Error(t('main.runtime.manifestInvalid'))
    const value = manifest as Record<string, unknown>
    // 仅依赖脚本走审批；私有安装根不能携带未经审批的 lifecycle 或放行全体依赖。
    if (value.scripts && (typeof value.scripts !== 'object' || Object.keys(value.scripts).length))
      throw new Error(t('main.runtime.rootScriptsDenied'))
    // pnpm 12 忽略 legacy pnpm 字段；原样保留，但不从 manifest 授予依赖脚本权限。
    return value
  }

  async function readWorkspacePolicy(dir: string): Promise<RuntimeWorkspaceSnapshot> {
    const path = join(dir, WORKSPACE_POLICY)
    await assertPlainPath(path)
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) return { policy: { packages: ['.'], allowBuilds: {} } }
    if (!info.isFile() || info.nlink !== 1 || info.size > 1_048_576)
      throw new Error(t('main.runtime.workspaceInvalid'))
    const raw = await readFile(path, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(t('main.runtime.workspaceInvalid'))
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error(t('main.runtime.workspaceInvalid'))
    const value = parsed as Record<string, unknown>
    const delegatesReleaseAge = Object.hasOwn(value, 'include')
    if (
      Object.keys(value).length !== (delegatesReleaseAge ? 3 : 2) ||
      !Array.isArray(value.packages) ||
      value.packages.length !== 1 ||
      value.packages[0] !== '.' ||
      !value.allowBuilds ||
      typeof value.allowBuilds !== 'object' ||
      Array.isArray(value.allowBuilds)
    )
      throw new Error(t('main.runtime.workspaceInvalid'))
    const entries = Object.entries(value.allowBuilds)
    if (
      entries.length > 256 ||
      entries.some(([identity, allowed]) => {
        try {
          buildPackageIdentity(identity)
          return allowed !== true
        } catch {
          return true
        }
      })
    )
      throw new Error(t('main.runtime.workspaceInvalid'))
    // 支持本模块写出的 JSON-as-YAML；拒绝重复键和不明确的自定义 YAML 策略。
    if (raw.replace(/\s/g, '') !== JSON.stringify(parsed))
      throw new Error(t('main.runtime.workspaceInvalid'))
    const policy: RuntimeWorkspacePolicy = {
      packages: ['.'],
      allowBuilds: value.allowBuilds as Record<string, true>
    }
    if (!delegatesReleaseAge) return { policy, raw }
    const include = value.include
    if (!include || typeof include !== 'object' || Array.isArray(include))
      throw new Error(t('main.runtime.workspaceInvalid'))
    const sources = Object.entries(include)
    const [includedPath, keys] = sources[0] ?? []
    if (
      sources.length !== 1 ||
      !includedPath ||
      !/^\.\/pnpm-release-age-[a-f0-9]{64}\.yaml$/.test(includedPath) ||
      !Array.isArray(keys) ||
      keys.length !== 1 ||
      keys[0] !== 'minimumReleaseAgeExclude'
    )
      throw new Error(t('main.runtime.workspaceInvalid'))
    // pnpm 校验被委派的内容；Hub 校验本地写入目标，且不从该文件读取构建授权。
    const ageRaw = await readOwnedText(join(dir, includedPath), 1_048_576)
    if (ageRaw === null) throw new Error(t('main.runtime.workspaceInvalid'))
    return { policy, raw, releaseAge: { path: includedPath, raw: ageRaw } }
  }

  async function prepareWorkspacePolicy(
    dir: string,
    workspace: RuntimeWorkspaceSnapshot,
    registryHash: string
  ): Promise<RuntimeWorkspaceSnapshot> {
    const path = releaseAgePath(registryHash)
    if (workspace.releaseAge?.path === path) return workspace
    // 先备好目标，再原子切换 include；不同 registry 路由不共享 pnpm 的版本排除项。
    const agePath = join(dir, path)
    if ((await readOwnedText(agePath, 1_048_576)) === null)
      await writeFile(agePath, '', { flag: 'wx', mode: 0o600 })
    await writeWorkspacePolicy(dir, workspace, workspace.policy, path)
    return readWorkspacePolicy(dir)
  }

  async function writeWorkspacePolicy(
    dir: string,
    before: RuntimeWorkspaceSnapshot,
    policy: RuntimeWorkspacePolicy,
    agePath: string
  ): Promise<void> {
    assertActive()
    await assertPlainPath(dir)
    const path = join(dir, WORKSPACE_POLICY)
    await assertPlainPath(path)
    const raw = `${JSON.stringify({ ...policy, include: { [agePath]: ['minimumReleaseAgeExclude'] } }, null, 2)}\n`
    const temp = `${path}.${randomUUID()}.tmp`
    const file = await open(temp, 'wx', 0o600)
    try {
      try {
        await file.writeFile(raw)
      } finally {
        await file.close()
      }
      if (!sameWorkspace(await readWorkspacePolicy(dir), before))
        throw new Error(t('main.runtime.workspaceChanged'))
      assertActive()
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true })
    }
  }

  async function readApprovalProof(
    dir: string
  ): Promise<{ proof?: BuildApprovalProof; raw?: string }> {
    const raw = await readOwnedText(join(dir, APPROVAL_PROOF), 262_144)
    if (raw === null) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      raw.trim() !== JSON.stringify(parsed, null, 2)
    )
      throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    const value = parsed as Record<string, unknown>
    if (
      Object.keys(value).length !== 5 ||
      value.schema !== 1 ||
      typeof value.root !== 'string' ||
      !['registryHash', 'workspaceHash'].every(
        (key) => typeof value[key] === 'string' && /^[a-f0-9]{64}$/.test(value[key])
      ) ||
      !Array.isArray(value.identities) ||
      value.identities.length > 256
    )
      throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    const identities = value.identities.map(buildPackageIdentity)
    if (
      new Set(identities).size !== identities.length ||
      JSON.stringify(identities) !== JSON.stringify([...identities].sort())
    )
      throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    return { proof: value as unknown as BuildApprovalProof, raw }
  }

  async function commitBuildApprovals(
    dir: string,
    registryHash: string,
    allowBuilds: Record<string, true>,
    workspace: RuntimeWorkspaceSnapshot
  ): Promise<RuntimeWorkspaceSnapshot> {
    const before = await readApprovalProof(dir)
    const policy: RuntimeWorkspacePolicy = { packages: ['.'], allowBuilds }
    const agePath = releaseAgePath(registryHash)
    const proof: BuildApprovalProof = {
      schema: 1,
      root: await realpath(dir),
      registryHash,
      workspaceHash: workspaceFingerprint(policy),
      identities: Object.keys(allowBuilds).sort()
    }
    // empty → provenance → matching grant；任意中间故障都不能暴露无来源的可执行授权。
    await writeWorkspacePolicy(dir, workspace, { packages: ['.'], allowBuilds: {} }, agePath)
    const path = join(dir, APPROVAL_PROOF)
    await assertPlainPath(path)
    if (before.raw !== undefined && (await readOwnedText(path, 262_144)) !== before.raw)
      throw new Error(t('main.runtime.pendingRecoveryInvalid'))
    await writeFile(path, `${JSON.stringify(proof, null, 2)}\n`, {
      encoding: 'utf8',
      flag: before.raw === undefined ? 'wx' : 'w',
      mode: 0o600
    })
    const empty = await readWorkspacePolicy(dir)
    if (empty.releaseAge?.raw !== workspace.releaseAge?.raw)
      throw new Error(t('main.runtime.workspaceChanged'))
    await writeWorkspacePolicy(dir, empty, policy, agePath)
    return readWorkspacePolicy(dir)
  }

  async function writePrivateManifest(
    dir: string,
    manifest: Record<string, unknown>
  ): Promise<void> {
    assertActive()
    await assertPlainPath(dir)
    await assertPlainPath(join(dir, 'package.json'))
    await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }

  async function doInstall(
    version: string,
    onProgress?: (progress: InstallProgress) => void
  ): Promise<InstalledRuntime> {
    assertVersion(version)
    assertActive()
    const dir = runtimeDirFor(options.runtimesDir, version)
    const markerPath = join(dir, INSTALLING_MARKER)

    await assertPlainPath(options.runtimesDir)
    await assertPlainPath(dir)
    await assertPlainPath(markerPath)
    const markerInfo = await lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (markerInfo && (!markerInfo.isFile() || markerInfo.nlink !== 1))
      throw new Error(t('main.runtime.markerInvalid'))
    const previousProof = recoveryFromMarker(await readOwnedText(markerPath, 65_536), version)
    await assertPlainPath(join(dir, 'node_modules'))
    await assertPlainPath(join(dir, 'node_modules', '.pnpm'))
    await assertCachePaths()
    await mkdir(options.runtimesDir, { recursive: true })
    await mkdir(dir, { recursive: true })
    await assertPlainPath(dir)
    let workspace = await readWorkspacePolicy(dir)
    await writePrivateManifest(dir, await privateManifest(dir))
    const markerValue: {
      version: string
      startedAt: string
      pid: number
      recovery?: InstallRecoveryProof
    } = { version, startedAt: new Date().toISOString(), pid: process.pid }
    // 保留同一安装根的最后已核验证据，直到 native 提供可替代的新状态。
    if (previousProof?.root === (await realpath(dir))) markerValue.recovery = previousProof
    let marker = JSON.stringify(markerValue, null, 2)
    await writeFile(markerPath, marker, 'utf8')
    onProgress?.({
      phase: 'installing',
      version,
      detail: t('main.runtime.installing', { packageName: DSH_PACKAGE_NAME, version })
    })

    const pnpm = await getPnpmInvocation()
    // CLI 固定脚本策略：全局配置或环境变量不能放行脚本，也不能隐藏待批准依赖。
    const registry = await effectiveInstallRegistries(pnpm)
    const approval = await readApprovalProof(dir)
    workspace = await prepareWorkspacePolicy(dir, workspace, registry.hash)
    const rootIdentity = await realpath(dir)
    const identities = Object.keys(workspace.policy.allowBuilds).sort()
    // 旧记录只能提供待重新确认候选，不能绕过当前 routing 的 grant provenance。
    let invalidatedGrants: string[] =
      approval.proof?.root === rootIdentity ? [...approval.proof.identities] : []
    if (
      identities.length &&
      (!approval.proof ||
        approval.proof.root !== rootIdentity ||
        approval.proof.registryHash !== registry.hash ||
        approval.proof.workspaceHash !== workspaceFingerprint(workspace.policy) ||
        JSON.stringify(approval.proof.identities) !== JSON.stringify(identities))
    ) {
      invalidatedGrants = [...new Set([...invalidatedGrants, ...identities])]
      await writeWorkspacePolicy(
        dir,
        workspace,
        { packages: ['.'], allowBuilds: {} },
        releaseAgePath(registry.hash)
      )
      workspace = await readWorkspacePolicy(dir)
    }
    const commonArgs = [
      '--dir',
      dir,
      '--reporter=ndjson',
      '--config.loglevel=info',
      '--config.strict-dep-builds=true',
      '--config.dangerously-allow-all-builds=false',
      '--config.ignore-pnpmfile=true',
      '--config.ignore-scripts=false',
      '--config.global=false',
      '--config.enable-global-virtual-store=false',
      `--config.virtual-store-dir=${join(dir, 'node_modules', '.pnpm')}`,
      ...cacheArgs()
    ]
    const installArgs = [
      'add',
      ...commonArgs,
      `--config.allow-builds=${JSON.stringify(workspace.policy.allowBuilds)}`,
      '--save-exact',
      `${DSH_PACKAGE_NAME}@${version}`,
      ...registry.args
    ]
    const registryHash = registry.hash
    const installed = await runPnpmCommand(pnpm, installArgs, version, onProgress)
    const afterAdd = await readWorkspacePolicy(dir)
    let expectedWorkspace = afterAdd
    if (afterAdd.raw !== workspace.raw) throw new Error(t('main.runtime.workspaceChanged'))
    if (installed.pending.length || installed.ignoredError) {
      const state = await nativePendingState(version)
      const root = await realpath(dir)
      if (installed.pending.length === 0) {
        const previousMatches =
          previousProof?.root === root &&
          previousProof.registryHash === registryHash &&
          previousProof.lockfileHash === state?.lockfileHash &&
          previousProof.modulesHash === state?.modulesHash
        const canReconfirm =
          state &&
          invalidatedGrants.length > 0 &&
          state.pending.every((identity) => invalidatedGrants.includes(identity))
        if (!state) recoveryRejected('native-state-missing')
        if (!state.pending.length) recoveryRejected('native-pending-empty')
        if (!previousMatches && !canReconfirm) recoveryRejected('native-pending-unconfirmed')
        installed.pending = state.pending
      }
      if (state) {
        if (JSON.stringify(state.pending) !== JSON.stringify(installed.pending))
          recoveryRejected('native-pending-mismatch')
        markerValue.recovery = {
          schema: 1,
          root,
          registryHash,
          lockfileHash: state.lockfileHash,
          modulesHash: state.modulesHash
        }
        if ((await readOwnedText(markerPath, 65_536)) !== marker)
          throw new Error(t('main.runtime.markerChanged'))
        marker = JSON.stringify(markerValue, null, 2)
        await writeFile(markerPath, marker, 'utf8')
      }
    }
    if (installed.pending.length) {
      const packages = Object.freeze([...installed.pending])
      let approved: boolean
      try {
        approved = (await options.confirmBuildScripts?.(version, packages)) === true
      } catch (error) {
        throw new Error(safeText(error instanceof Error ? error.message : String(error)), {
          cause: error
        })
      }
      if (!approved) {
        throw new Error(
          t('main.runtime.buildsDenied', {
            packageName: DSH_PACKAGE_NAME,
            version,
            packages: packages.join(', ')
          })
        )
      }
      assertActive()
      if ((await effectiveInstallRegistries(pnpm)).hash !== registryHash)
        throw new Error(t('main.runtime.pendingRecoveryInvalid'))
      if (markerValue.recovery) {
        const state = await nativePendingState(version)
        if (
          !state ||
          state.lockfileHash !== markerValue.recovery.lockfileHash ||
          state.modulesHash !== markerValue.recovery.modulesHash ||
          JSON.stringify(state.pending) !== JSON.stringify(packages)
        )
          throw new Error(t('main.runtime.pendingRecoveryInvalid'))
      }
      const workspace = await readWorkspacePolicy(dir)
      if (!sameWorkspace(workspace, afterAdd)) throw new Error(t('main.runtime.workspaceChanged'))
      const allowBuilds = { ...workspace.policy.allowBuilds }
      for (const identity of packages) allowBuilds[identity] = true
      if (Object.keys(allowBuilds).length > 256) throw new Error(t('main.runtime.workspaceInvalid'))
      expectedWorkspace = await commitBuildApprovals(dir, registryHash, allowBuilds, workspace)
      // native pnpm 仅按裸包名选择；精确版本授权和完成证据仍通过完整标识对账。
      const selectedNames = [
        ...new Set(packages.map((identity) => identity.slice(0, identity.lastIndexOf('@'))))
      ]
      const rebuilt = await runPnpmCommand(
        pnpm,
        [
          'rebuild',
          '--pending',
          ...selectedNames,
          ...commonArgs,
          `--config.allow-builds=${JSON.stringify(allowBuilds)}`,
          ...registry.args
        ],
        version,
        onProgress
      )
      if (
        rebuilt.ignoredError ||
        rebuilt.pending.length ||
        packages.some((identity) => !rebuilt.completed.has(identity))
      ) {
        throw new Error(
          t('main.runtime.buildsUnconfirmed', { packageName: DSH_PACKAGE_NAME, version })
        )
      }
    }
    onProgress?.({ phase: 'installing', version, detail: t('main.runtime.verifyInstall') })
    const entry = runtimeEntryFor(options.runtimesDir, version)
    await assertPrivateEntry(version)
    if (!sameWorkspace(await readWorkspacePolicy(dir), expectedWorkspace))
      throw new Error(t('main.runtime.workspaceChanged'))
    assertActive()
    await assertPlainPath(markerPath)
    if ((await readFile(markerPath, 'utf8')) !== marker)
      throw new Error(t('main.runtime.markerChanged'))
    await rm(markerPath, { force: true })
    onProgress?.({ phase: 'installing', version, detail: t('main.runtime.installComplete') })
    const stats = await stat(dir)
    return { version, dir, entry, installedAt: stats.mtime.toISOString() }
  }
}

/** 读取安装标记（诊断用） */
export async function readInstallingMarker(
  runtimesDir: string,
  version: string
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(join(runtimeDirFor(runtimesDir, version), INSTALLING_MARKER), 'utf8')
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}
