import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { LocalInstance, PluginRegistryOption } from '@shared/contracts'
import { redactLine, redactSecret } from '@shared/redact'
import { pluginRegistryArguments, pluginRegistryEnvironment } from './plugin-registry-arguments'
import { InstanceStoreError } from '../registry/instance-store'
import type { CommandResult, CommandRunner } from './exec-file'
import type { PluginCommandDeps, PluginCommandOptions } from './plugin-command'
import { pluginMessage } from './plugin-messages'

export interface PluginManagedCommandOptions extends PluginCommandOptions {
  expected?: { name: string; version: string }
  ignoreScripts?: boolean
}

/** 只读查询与加载选择不修改包布局；禁脚本 store add 仅预热缓存。 */
export function pluginCommandMutatesPackages(args: string[], ignoreScripts = false): boolean {
  if (
    [
      'list',
      'ls',
      'view',
      'info',
      'help',
      '--help',
      '--version',
      'enable',
      'disable',
      'allow-version'
    ].includes(args[0] ?? '')
  )
    return false
  if (args[0] === 'config' && ['get', 'list'].includes(args[1] ?? '')) return false
  const scriptsDisabled =
    (ignoreScripts ||
      args.includes('--ignore-scripts') ||
      args.includes('--config.ignore-scripts=true')) &&
    !args.some((arg) => /^(?:--ignore-scripts|--config\.ignore-scripts)=false$/.test(arg))
  return !(args[0] === 'store' && args[1] === 'add' && scriptsDisabled)
}

export interface PluginManagedCommandRunner {
  runManagedPlugin(
    instance: LocalInstance,
    args: string[],
    resolved: { entry: string; version: string },
    registry?: PluginRegistryOption | null,
    options?: PluginManagedCommandOptions
  ): Promise<CommandResult>
  /** 只检查目标安装的官方 operations 导出，不读取或修改 profile。 */
  supportsManagedProbe(
    instance: LocalInstance,
    resolved: { entry: string; version: string }
  ): Promise<boolean>
}

export type ManagedPluginCommandReason =
  'managed-unavailable' | 'managed-failed' | 'managed-cancelled' | 'managed-protocol'

export class ManagedPluginCommandError extends InstanceStoreError {
  constructor(
    readonly reason: ManagedPluginCommandReason,
    message: string
  ) {
    super('invalid-state', message)
  }
}

/** 布局预检拒绝不是包执行失败，不能进入移除或恢复写路径。 */
export class PnpmProfileAdmissionError extends InstanceStoreError {
  constructor(cause: unknown) {
    super('invalid-state', cause instanceof Error ? cause.message : String(cause))
    this.cause = cause
  }
}

export async function assertPluginPnpmProfile(
  check: PluginCommandDeps['assertPnpmProfile'],
  profileDir: string,
  entry: string
): Promise<void> {
  try {
    await check?.(profileDir, entry)
  } catch (error) {
    if (error instanceof PnpmProfileAdmissionError) throw error
    throw new PnpmProfileAdmissionError(error)
  }
}

interface PluginEnvironment {
  home: string
  profile: string
  node: string | null
  env: NodeJS.ProcessEnv
}

const OUTPUT_BYTES = 16_384
const OUTER_OUTPUT_BYTES = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const CANCELLATION_GRACE_MS = 5_000
interface ActiveManagedProfile {
  quarantined: boolean
  settled: Promise<void>
  finish(): void
  marker?: {
    path: string
    fd: number | null
    dev: number
    ino: number
    nonce: string
  }
}
const activeProfiles = new Map<string, ActiveManagedProfile>()
const persistedSettlements = new Map<string, Promise<void>>()
const QUARANTINE_FILE = '.dsh-hub-plugin-quarantine.json'
const profileKey = (dir: string): string => {
  let ancestor = resolve(dir)
  const missing: string[] = []
  for (;;) {
    try {
      return join(realpathSync(ancestor), ...missing)
    } catch {
      const parent = dirname(ancestor)
      if (parent === ancestor) return resolve(dir)
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

function markerExists(key: string): boolean {
  try {
    lstatSync(join(key, QUARANTINE_FILE))
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

function saveMarker(
  active: ActiveManagedProfile,
  reason: string,
  controllerPid: number | null
): void {
  const marker = active.marker
  if (marker?.fd == null) return
  const text = `${JSON.stringify({
    schemaVersion: 1,
    reason,
    controllerPid,
    ownerPid: process.pid,
    nonce: marker.nonce
  })}\n`
  const bytes = writeSync(marker.fd, text, 0, 'utf8')
  ftruncateSync(marker.fd, bytes)
  fsyncSync(marker.fd)
}

function closeMarker(active: ActiveManagedProfile): void {
  if (active.marker?.fd == null) return
  closeSync(active.marker.fd)
  active.marker.fd = null
}

/** 只清理由此操作创建、身份与 nonce 都仍匹配的 marker，不删除其它写入者的记录。 */
function removeOwnMarker(active: ActiveManagedProfile): boolean {
  const marker = active.marker
  if (!marker) return true
  try {
    const stat = lstatSync(marker.path)
    if (!stat.isFile() || stat.dev !== marker.dev || stat.ino !== marker.ino || stat.size > 4096)
      return false
    const value: unknown = JSON.parse(readFileSync(marker.path, 'utf8'))
    if (!isRecord(value) || value.nonce !== marker.nonce) return false
    unlinkSync(marker.path)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function markUnknown(
  active: ActiveManagedProfile,
  reason: string,
  controllerPid: number | null
): void {
  active.quarantined = true
  try {
    saveMarker(active, reason, controllerPid)
  } catch {
    // 初始 marker 已落盘；改写失败仍保留隔离，不能把无法记录当作已结束。
  }
}

/** 未有可信完成回执的 profile 禁止继续写入；持久 marker 在应用重启后仍生效。 */
export function isManagedProfileQuarantined(profileDir: string): boolean {
  const key = profileKey(profileDir)
  const active = activeProfiles.get(key)
  return active?.quarantined === true || markerExists(key)
}

/**
 * 结果未知（而非仅仅正在收尾）的 profile 才需要禁止新的队列/读取窗口。
 * marker 由本进程的活动写持有且未隔离时，只表示该写尚在进行。
 */
export function isManagedProfileUnknown(profileDir: string): boolean {
  const key = profileKey(profileDir)
  const active = activeProfiles.get(key)
  if (active) return active.quarantined === true
  return markerExists(key)
}

/** 只在可信完成回执后释放租约和资源；控制器退出或 PID 不再存在不证明包进程已结束。 */
export function waitManagedProfileSettled(profileDir: string): Promise<void> {
  const key = profileKey(profileDir)
  const active = activeProfiles.get(key)
  if (active) return active.settled
  if (!markerExists(key)) return Promise.resolve()
  let pending = persistedSettlements.get(key)
  if (!pending) {
    pending = new Promise<void>(() => {
      /* 未知操作只能在人工核验后恢复，不能按 PID 自动完成。 */
    })
    persistedSettlements.set(key, pending)
  }
  return pending
}

/** 运行中 Host 的写请求同样先登记；断连不代表远端包操作已结束。 */
export function beginLivePluginMutation(profileDir: string): {
  settle(): void
  unknown(): void
} {
  const key = profileKey(profileDir)
  if (activeProfiles.has(key) || markerExists(key)) {
    throw new ManagedPluginCommandError(
      'managed-protocol',
      pluginMessage('main.plugin.managed.previousUnknown')
    )
  }
  let finish!: () => void
  const settled = new Promise<void>((resolveSettled) => {
    finish = resolveSettled
  })
  const active: ActiveManagedProfile = { quarantined: false, settled, finish }
  activeProfiles.set(key, active)
  try {
    mkdirSync(key, { recursive: true, mode: 0o700 })
    const path = join(key, QUARANTINE_FILE)
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600)
    const stat = fstatSync(fd)
    active.marker = { path, fd, dev: stat.dev, ino: stat.ino, nonce: randomUUID() }
    saveMarker(active, 'live-request-running', null)
  } catch (error) {
    closeMarker(active)
    removeOwnMarker(active)
    activeProfiles.delete(key)
    active.finish()
    throw error
  }
  let complete = false
  return {
    settle() {
      if (complete) return
      complete = true
      if (!removeOwnMarker(active)) {
        closeMarker(active)
        markUnknown(active, 'live-marker-identity-changed', null)
        throw new ManagedPluginCommandError(
          'managed-protocol',
          pluginMessage('main.plugin.managed.previousUnknown')
        )
      }
      closeMarker(active)
      activeProfiles.delete(key)
      active.finish()
    },
    unknown() {
      if (complete) return
      complete = true
      markUnknown(active, 'live-response-unknown', null)
      closeMarker(active)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trustedCompletion(
  stdout: string,
  marker: string,
  probe: boolean
): Record<string, unknown> | null {
  const lines = stdout.split('\n').filter((line) => line.startsWith(marker))
  let reply: unknown
  try {
    reply = lines.length === 1 ? JSON.parse(lines[0]!.slice(marker.length)) : null
  } catch {
    return null
  }
  if (!isRecord(reply)) return null
  if (reply.kind === 'probe') return probe && reply.supported === true ? reply : null
  if (reply.kind === 'error') {
    return reply.settled === true &&
      typeof reply.message === 'string' &&
      (reply.reason === 'managed-unavailable' ||
        reply.reason === 'managed-cancelled' ||
        reply.reason === 'managed-failed')
      ? reply
      : null
  }
  if (
    probe ||
    reply.kind !== 'result' ||
    typeof reply.cancelled !== 'boolean' ||
    !isRecord(reply.result)
  )
    return null
  const result = reply.result
  return typeof result.exitCode === 'number' &&
    Number.isInteger(result.exitCode) &&
    result.exitCode >= 0 &&
    typeof result.output === 'string' &&
    typeof result.truncated === 'boolean' &&
    typeof result.logPath === 'string' &&
    (result.timedOut === undefined || typeof result.timedOut === 'boolean')
    ? reply
    : null
}

/**
 * 固定控制脚本只解析主进程 JSON 和白名单命令参数，不创建 Host 或加载插件。
 *
 * 官方 operations 与内置 bundle 必须经入口的真实路径解析：pnpm 隔离布局把
 * `@deepseek-ai/dsh` 链接进 `.pnpm/...`，`@deepseek-ai/dsh-plugin-manager` 等依赖
 * 只在真实目录旁可解析，因此 `createRequire` 与 `runPluginCommand` 的 `installAnchor`
 * 都使用 `realEntry`。规范化必须用 `realpathSync.native`：JS 版 `realpathSync` 在
 * Windows 不展开 8.3 短名、在 macOS 不纠正路径大小写；Host 模块目录同样按原生
 * realpath 解析，只有 `profileKey` 仍用 JS 版比较 profile 路径，与其它 profile
 * 互斥键保持同口径。
 */
const MANAGED_SCRIPT = [
  "const { createRequire } = require('node:module')",
  "const { realpathSync } = require('node:fs')",
  "const { pathToFileURL } = require('node:url')",
  "const { createInterface } = require('node:readline')",
  'const request = JSON.parse(process.argv[1])',
  'const entry = process.argv[2]',
  'const args = process.argv.slice(6)',
  'const controller = new AbortController()',
  'const input = createInterface({ input: process.stdin })',
  "input.on('line', line => { if (line === 'cancel') controller.abort() })",
  "process.on('SIGTERM', () => controller.abort())",
  "process.on('SIGINT', () => controller.abort())",
  'const emit = reply => new Promise((resolve, reject) => {',
  "  process.stdout.write('\\n' + request.marker + JSON.stringify(reply) + '\\n', error => error ? reject(error) : resolve())",
  '})',
  ';(async () => {',
  '  let operationStarted = false',
  '  try {',
  '    const realEntry = realpathSync.native(entry)',
  '    let operations',
  '    let operationsPath',
  '    try {',
  "      operationsPath = createRequire(realEntry).resolve('@deepseek-ai/dsh-plugin-manager/operations')",
  '    } catch (error) {',
  "      await emit({ kind: 'error', settled: true, reason: 'managed-unavailable', message: 'require newer dsh operations: ' + String(error?.message ?? error) })",
  '      return',
  '    }',
  '    try {',
  '      operations = await import(pathToFileURL(operationsPath).href)',
  '    } catch (error) {',
  "      await emit({ kind: 'error', settled: true, reason: 'managed-failed', message: String(error?.message ?? error) })",
  '      return',
  '    }',
  "    if (typeof operations.runPluginCommand !== 'function') {",
  "      await emit({ kind: 'error', settled: true, reason: 'managed-unavailable', message: 'require newer dsh operations: runPluginCommand export is missing' })",
  '      return',
  '    }',
  "    if (controller.signal.aborted) { await emit({ kind: 'error', settled: true, reason: 'managed-cancelled', message: 'Plugin operation cancelled before package command' }); return }",
  "    if (request.probe) { await emit({ kind: 'probe', supported: true }); return }",
  "    const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'))",
  '    operationStarted = true',
  '    const result = await operations.runPluginCommand({',
  '      profile: request.profile, dir: request.dir, installAnchor: realEntry, cwd: request.cwd',
  '    }, args, {',
  "      execution: 'service', activateNewBundles: false, expected: request.expected,",
  '      env, signal: controller.signal, outputBytes: request.outputBytes,',
  '      lookupTimeoutMs: request.lookupTimeoutMs, idleTimeoutMs: request.idleTimeoutMs',
  '    })',
  "    await emit({ kind: 'result', result, cancelled: controller.signal.aborted })",
  '  } catch (error) {',
  "    await emit({ kind: 'error', settled: !operationStarted, reason: operationStarted ? 'managed-protocol' : controller.signal.aborted ? 'managed-cancelled' : 'managed-failed', message: String(error?.message ?? error) })",
  '  } finally {',
  '    input.close()',
  '    process.stdin.destroy()',
  '  }',
  '})().catch(() => { process.exitCode = 1 })'
].join('\n')

const safeText = (value: string): string =>
  redactSecret(
    value
      .split(/(["'<>])/)
      .map(redactLine)
      .join('')
  )

/** 取消只发送受控消息，close 加可信完成回执才允许下一次 profile 写操作。 */
export const runCooperativeManagedCommand: CommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(
        new ManagedPluginCommandError(
          'managed-cancelled',
          pluginMessage('main.plugin.managed.cancelledBeforeStart')
        )
      )
      return
    }
    const request = JSON.parse(args[args.indexOf('--') + 1]!) as {
      dir: string
      marker: string
      probe?: boolean
    }
    const key = profileKey(request.dir)
    if (activeProfiles.has(key) || markerExists(key)) {
      reject(
        new ManagedPluginCommandError(
          'managed-protocol',
          pluginMessage('main.plugin.managed.previousUnknown')
        )
      )
      return
    }
    let finish!: () => void
    const settled = new Promise<void>((resolveSettled) => {
      finish = resolveSettled
    })
    const active: ActiveManagedProfile = { quarantined: false, settled, finish }
    activeProfiles.set(key, active)
    if (!request.probe) {
      try {
        mkdirSync(key, { recursive: true, mode: 0o700 })
        const path = join(key, QUARANTINE_FILE)
        const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600)
        const stat = fstatSync(fd)
        active.marker = { path, fd, dev: stat.dev, ino: stat.ino, nonce: request.marker }
        saveMarker(active, 'operation-running', null)
      } catch (error) {
        closeMarker(active)
        removeOwnMarker(active)
        activeProfiles.delete(key)
        active.finish()
        reject(error)
        return
      }
    }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(command, args, {
        env: options?.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      closeMarker(active)
      removeOwnMarker(active)
      activeProfiles.delete(key)
      active.finish()
      reject(error)
      return
    }
    try {
      saveMarker(active, 'operation-running', child.pid ?? null)
    } catch {
      markUnknown(active, 'marker-write-failed', child.pid ?? null)
    }
    let stdout: Buffer = Buffer.alloc(0)
    let stderr: Buffer = Buffer.alloc(0)
    let failure: Error | undefined
    let cancellationTimer: NodeJS.Timeout | undefined
    const append = (previous: Buffer, bytes: Buffer): Buffer =>
      Buffer.concat([previous, bytes]).subarray(-OUTER_OUTPUT_BYTES)
    child.stdout.on('data', (bytes: Buffer) => {
      stdout = append(stdout, bytes)
    })
    child.stderr.on('data', (bytes: Buffer) => {
      stderr = append(stderr, bytes)
    })
    child.on('error', (error) => {
      failure = error
    })
    child.stdin.on('error', () => {
      /* close 和回执决定操作结果，管道关闭不提前放行。 */
    })
    const cancel = (): void => {
      if (!child.stdin.destroyed) child.stdin.write('cancel\n')
      cancellationTimer ??= setTimeout(() => {
        markUnknown(active, 'cancellation-timeout', child.pid ?? null)
        reject(
          new ManagedPluginCommandError(
            'managed-protocol',
            pluginMessage('main.plugin.managed.cancellationUnknown')
          )
        )
      }, CANCELLATION_GRACE_MS)
    }
    options?.signal?.addEventListener('abort', cancel, { once: true })
    if (options?.signal?.aborted) cancel()
    const timer = setTimeout(cancel, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(cancellationTimer)
      options?.signal?.removeEventListener('abort', cancel)
      const completion =
        code === 0 && signal === null && !failure
          ? trustedCompletion(stdout.toString('utf8'), request.marker, request.probe === true)
          : null
      const neverStarted = failure !== undefined && child.pid === undefined
      if ((completion !== null || neverStarted) && removeOwnMarker(active)) {
        closeMarker(active)
        active.quarantined = false
        activeProfiles.delete(key)
        active.finish()
      } else {
        markUnknown(
          active,
          signal === null ? 'completion-missing-or-invalid' : 'controller-signal-exit',
          child.pid ?? null
        )
        closeMarker(active)
      }
      if (failure) reject(failure)
      else if (signal !== null || completion === null || active.quarantined)
        reject(
          new ManagedPluginCommandError(
            'managed-protocol',
            signal === null
              ? pluginMessage('main.plugin.managed.receiptInvalid')
              : pluginMessage('main.plugin.managed.signalExit', { signal })
          )
        )
      else
        resolve({
          code: code ?? 1,
          stdout: stdout.toString('utf8'),
          stderr: stderr.toString('utf8')
        })
    })
  })

export function createManagedPluginCommandRunner(
  deps: PluginCommandDeps,
  resolveEnvironment: (instance: LocalInstance, entry: string) => Promise<PluginEnvironment>
): PluginManagedCommandRunner {
  const run = deps.runManaged ?? runCooperativeManagedCommand

  async function invoke(
    instance: LocalInstance,
    args: string[],
    resolved: { entry: string; version: string },
    registry: PluginRegistryOption | null | undefined,
    options: PluginManagedCommandOptions = {},
    probe = false
  ): Promise<Record<string, unknown>> {
    if (options.signal?.aborted)
      throw new ManagedPluginCommandError(
        'managed-cancelled',
        pluginMessage('main.plugin.managed.cancelledBeforeStart')
      )
    const { home, profile, node, env: baseEnv } = await resolveEnvironment(instance, resolved.entry)
    if (isManagedProfileQuarantined(join(home, 'profiles', profile)))
      throw new ManagedPluginCommandError(
        'managed-protocol',
        pluginMessage('main.plugin.managed.previousUnknown')
      )
    if (!probe && pluginCommandMutatesPackages(args, options.ignoreScripts))
      await assertPluginPnpmProfile(
        deps.assertPnpmProfile,
        join(home, 'profiles', profile),
        resolved.entry
      )
    if (!probe && deps.prepareProfile) await deps.prepareProfile({ home, profile })
    if (options.signal?.aborted)
      throw new ManagedPluginCommandError(
        'managed-cancelled',
        pluginMessage('main.plugin.managed.cancelledBeforeStart')
      )
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...pluginRegistryEnvironment(args, registry),
      ...(node === null ? deps.nodeInvocation.env : {}),
      DSH_HOME: home,
      ...(options.ignoreScripts
        ? { npm_config_ignore_scripts: 'true', NPM_CONFIG_IGNORE_SCRIPTS: 'true' }
        : {})
    }
    const marker = `DSH_HUB_MANAGED_${randomUUID()}:`
    const request = {
      marker,
      probe,
      profile,
      dir: join(home, 'profiles', profile),
      cwd: process.cwd(),
      expected: options.expected,
      outputBytes: OUTPUT_BYTES,
      lookupTimeoutMs: Math.min(options.timeoutMs ?? 20_000, 20_000),
      idleTimeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    }
    const fullArgs = [
      ...(options.ignoreScripts
        ? args.filter((arg) => arg !== '--ignore-scripts' && arg !== '--config.ignore-scripts=true')
        : args),
      ...pluginRegistryArguments(args, registry, true),
      ...(options.ignoreScripts
        ? [
            args[0] === 'store' || args[0] === 'remove'
              ? '--config.ignore-scripts=true'
              : '--ignore-scripts'
          ]
        : [])
    ]
    // 只读预检不能替代官方 operations 的写锁；失败必须在 marker 与子进程之前透出。
    if (!probe && pluginCommandMutatesPackages(args, options.ignoreScripts))
      await assertPluginPnpmProfile(deps.assertPnpmProfile, request.dir, resolved.entry)
    let result: CommandResult
    try {
      result = await run(
        node ?? deps.nodeInvocation.command,
        [
          ...deps.nodeInvocation.args,
          '--eval',
          MANAGED_SCRIPT,
          '--',
          JSON.stringify(request),
          resolved.entry,
          'plugin',
          '--profile',
          profile,
          ...fullArgs
        ],
        { env, signal: options.signal, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS }
      )
    } catch (error) {
      if (error instanceof ManagedPluginCommandError) throw error
      throw new ManagedPluginCommandError(
        'managed-protocol',
        pluginMessage('main.plugin.managed.resultUnknown', {
          reason: safeText(error instanceof Error ? error.message : String(error))
        })
      )
    }
    const reply = trustedCompletion(result.stdout, marker, probe)
    if (result.code !== 0 || reply === null) {
      throw new ManagedPluginCommandError(
        'managed-protocol',
        pluginMessage('main.plugin.managed.receiptMissing', {
          reason: safeText(result.stderr.trim()).slice(-4096) || `exit ${result.code}`
        })
      )
    }
    const record = reply
    if (record.kind === 'error') {
      const reason =
        record.reason === 'managed-unavailable' || record.reason === 'managed-cancelled'
          ? record.reason
          : 'managed-failed'
      const detail = safeText(typeof record.message === 'string' ? record.message : '')
      throw new ManagedPluginCommandError(
        reason,
        detail === ''
          ? pluginMessage('main.plugin.managed.failed')
          : reason === 'managed-failed'
            ? pluginMessage('main.plugin.managed.failedReason', { reason: detail })
            : detail
      )
    }
    return record
  }

  return {
    async supportsManagedProbe(instance, resolved) {
      const reply = await invoke(instance, [], resolved, null, { timeoutMs: 20_000 }, true).catch(
        (error) => {
          if (error instanceof ManagedPluginCommandError && error.reason === 'managed-unavailable')
            return null
          throw error
        }
      )
      if (reply === null) return false
      if (reply.kind !== 'probe' || reply.supported !== true)
        throw new ManagedPluginCommandError(
          'managed-protocol',
          pluginMessage('main.plugin.managed.probeInvalid')
        )
      return true
    },
    async runManagedPlugin(instance, args, resolved, registry, options) {
      const reply = await invoke(instance, args, resolved, registry, options)
      const result = reply.result
      if (
        reply.kind !== 'result' ||
        typeof result !== 'object' ||
        result === null ||
        Array.isArray(result)
      )
        throw new ManagedPluginCommandError(
          'managed-protocol',
          pluginMessage('main.plugin.managed.receiptInvalid')
        )
      const packageResult = result as Record<string, unknown>
      if (
        typeof packageResult.exitCode !== 'number' ||
        !Number.isInteger(packageResult.exitCode) ||
        packageResult.exitCode < 0 ||
        typeof reply.cancelled !== 'boolean' ||
        typeof packageResult.output !== 'string' ||
        typeof packageResult.truncated !== 'boolean' ||
        typeof packageResult.logPath !== 'string'
      )
        throw new ManagedPluginCommandError(
          'managed-protocol',
          pluginMessage('main.plugin.managed.exitStatusMissing')
        )
      if (reply.cancelled === true)
        throw new ManagedPluginCommandError(
          'managed-cancelled',
          pluginMessage('main.plugin.managed.cancelledAndFinished')
        )
      if (packageResult.exitCode !== 0 || packageResult.timedOut === true)
        throw new ManagedPluginCommandError(
          'managed-failed',
          pluginMessage('main.plugin.managed.exitFailed', {
            code: packageResult.exitCode,
            reason:
              safeText(packageResult.output).slice(-4096) ||
              pluginMessage('main.plugin.managed.noOutput')
          })
        )
      return {
        code: 0,
        stdout: JSON.stringify(packageResult, (_key, value: unknown) =>
          typeof value === 'string' ? safeText(value) : value
        ),
        stderr: ''
      }
    }
  }
}
