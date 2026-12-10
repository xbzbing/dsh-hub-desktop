/**
 * 系统 dsh 的安装方式探测与 npm 全局原位升级。
 *
 * 只认 npm 全局布局：POSIX 为 `<prefix>/lib/node_modules/@deepseek-ai/dsh/...`，
 * Windows 为 `<prefix>/node_modules/@deepseek-ai/dsh/...`。pnpm 虚拟存储、本地依赖、
 * Homebrew shim 等都不在这个布局下，一律视为「不可代管」，交给原安装器。
 *
 * 升级用**系统 npm** 执行 `npm install -g --prefix <prefix>`，不改 Hub 自有运行时；
 * 也不再随包分发 npm。npm 以 node 直跑 npm-cli.js，不依赖 shebang 能否解析 node，
 * 也避开 Windows 对 `.cmd` 的直接执行限制。
 */
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, posix, win32 } from 'node:path'
import { redactLine, redactSecret } from '@shared/redact'
import { nodeModeExecutable } from '../node-mode'
import { execFileResult, type CommandRunner } from './exec-file'
import { pluginMessage } from './plugin-messages'

export const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'

/** 系统 npm 的调用方式：node 直跑 npm-cli.js。 */
export interface NpmInvocation {
  command: string
  prefixArgs: string[]
  env?: NodeJS.ProcessEnv
}

/**
 * 系统 dsh 的安装方式；只有 `npm-global` 才允许 Hub 代管升级。
 *
 * `npm-global-no-npm` 与 `unmanaged` 一样不可代管，但布局确实是 npm 全局安装、只是找不到可用的
 * 系统 npm：界面上不能把它说成「不是 npm 全局安装」，否则用户会去重装 dsh 而不是修 npm。
 */
export type SystemDshInstall =
  | { mode: 'npm-global'; prefix: string; npm: NpmInvocation }
  | { mode: 'npm-global-no-npm'; prefix: string }
  | { mode: 'unmanaged' }

/** 不可代管时的原因文案 key：布局命中但缺 npm 与「不是 npm 全局安装」要分开说。 */
export function systemDshReasonKey(
  mode: SystemDshInstall['mode'] | undefined
): 'detail.version.reason.globalNpmMissing' | 'detail.version.reason.globalUnmanaged' {
  return mode === 'npm-global-no-npm'
    ? 'detail.version.reason.globalNpmMissing'
    : 'detail.version.reason.globalUnmanaged'
}

/** PATH 里没有 npm 时也尝试的常见目录（GUI 启动、登录 PATH 解析失败的兜底）。 */
const FALLBACK_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']

/** 路径拼装跟目标平台走，而不是宿主平台：Windows 布局在 Linux 上跑测试也要成立。 */
function pathOps(platform: NodeJS.Platform): typeof posix {
  return platform === 'win32' ? win32 : posix
}

function slashes(path: string): string {
  return path.replace(/\\/g, '/')
}

/**
 * 从 dsh 入口的**真实路径**推导它所属的 npm 全局 prefix；非 npm 全局安装返回 null。
 * 判定跟 `platform` 走，与宿主平台无关（测试可显式传 Windows 路径）。
 */
export function npmGlobalPrefixFor(
  realPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const normalized = slashes(realPath)
  const marker = `/node_modules/${DSH_PACKAGE_NAME}/`
  const index = normalized.indexOf(marker)
  if (index <= 0) return null
  const root = normalized.slice(0, index)
  if (platform === 'win32') return root
  // POSIX 下必须正好是 <prefix>/lib：多一段或少一段都说明不是 npm 全局安装，不做猜测。
  if (!root.endsWith('/lib') || root.length === '/lib'.length) return null
  return root.slice(0, -'/lib'.length)
}

/** npm 全局安装里 dsh 入口的绝对路径（POSIX 多一层 lib），与 `npmGlobalPrefixFor` 互逆。 */
export function npmGlobalEntry(
  prefix: string,
  platform: NodeJS.Platform = process.platform
): string {
  const p = pathOps(platform)
  const nodeModules =
    platform === 'win32' ? p.join(prefix, 'node_modules') : p.join(prefix, 'lib', 'node_modules')
  return p.join(nodeModules, ...DSH_PACKAGE_NAME.split('/'), 'lib', 'bin.js')
}

/** 只取末尾若干行并脱敏：npm 的解析失败通常是一段带箭头的原因描述。 */
function failureDetail(stdout: string, stderr: string): string {
  const text = redactSecret(redactLine(`${stderr}\n${stdout}`)).trim()
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const tail = lines.slice(-8).join('\n')
  return tail.length > 600 ? `…${tail.slice(-600)}` : tail
}

function pathDirs(path: string, platform: NodeJS.Platform): string[] {
  const separator = platform === 'win32' ? ';' : delimiter
  return path
    .split(separator)
    .map((dir) => dir.trim())
    .filter((dir) => dir !== '')
}

/**
 * 在 PATH 里找 npm，并把入口收敛到 npm-cli.js 交给 node 执行。
 *
 * - POSIX：`<bin>/npm` 一般是 npm-cli.js 的符号链接，解析真实路径后直接作为脚本；
 *   node 优先用 PATH 上的，缺失时退回应用内置的 node 模式。
 * - Windows：只认 `npm.cmd`（`npm` 无扩展名在 cmd 下不可执行），npm-cli.js 在
 *   `<prefix>/node_modules/npm/bin/`，node 优先 `node.exe`，缺失时同样退回应用内置。
 */
function invocationFromNpm(
  npmPath: string,
  pathDirsToSearch: string[],
  platform: NodeJS.Platform,
  exists: (path: string) => boolean
): NpmInvocation | null {
  const p = pathOps(platform)
  const cli =
    platform === 'win32'
      ? p.join(p.dirname(npmPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : slashes(npmPath)
  if (!exists(cli)) return null
  const nodeName = platform === 'win32' ? 'node.exe' : 'node'
  /**
   * node 优先取这份 npm 自带的那个：`npm.cmd` 与 `node.exe` 同目录，
   * POSIX 下 `<prefix>/lib/node_modules/npm/bin` 对应 `<prefix>/bin/node`。
   * 取不到再按 PATH 顺序找，最后回退应用内置 node 模式。
   */
  const ownNode =
    platform === 'win32'
      ? p.join(p.dirname(npmPath), nodeName)
      : p.join(p.dirname(cli), '..', '..', '..', '..', 'bin', nodeName)
  const node = [ownNode, ...pathDirsToSearch.map((dir) => p.join(dir, nodeName))].find(
    (candidate) => exists(candidate)
  )
  if (node !== undefined) return { command: node, prefixArgs: [cli] }
  return { command: nodeModeExecutable(), prefixArgs: [cli], env: { ELECTRON_RUN_AS_NODE: '1' } }
}

/** 在给定 PATH 中解析系统 npm；找不到返回 null。 */
export async function resolveSystemNpm(input: {
  path: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  realpath?: (path: string) => Promise<string>
}): Promise<NpmInvocation | null> {
  const platform = input.platform ?? process.platform
  const p = pathOps(platform)
  const exists = input.exists ?? existsSync
  const dirs = [
    ...pathDirs(input.path, platform),
    ...(platform === 'win32' ? [] : FALLBACK_BIN_DIRS)
  ]
  const uniqueDirs = [...new Set(dirs)]
  const candidates =
    platform === 'win32'
      ? uniqueDirs.map((dir) => p.join(dir, 'npm.cmd'))
      : uniqueDirs.map((dir) => p.join(dir, 'npm'))
  const realpathOf = input.realpath ?? realpath
  /**
   * 首个能给出 npm-cli.js 的候选胜出，全部不可用才算没有系统 npm。
   * Windows 的 `npm.cmd` 可能来自已删除的 node 安装（旁边的 `node_modules/npm` 已不存在），
   * 这类候选要跳过并继续往后找；POSIX 上候选本身即可执行脚本，解析出的路径直接当脚本用。
   */
  for (const candidate of candidates) {
    if (!exists(candidate)) continue
    // 符号链接解析到 npm-cli.js；解析失败时按原路径当脚本（部分安装不做符号链接）。
    const resolved = await realpathOf(candidate).catch(() => candidate)
    const invocation = invocationFromNpm(resolved, uniqueDirs, platform, exists)
    if (invocation !== null) return invocation
  }
  return null
}

export interface SystemDshInstallOptions {
  run?: CommandRunner
  platform?: NodeJS.Platform
  /** 查找 npm 用的 PATH；缺省读取 process.env.PATH。 */
  path?: () => string | Promise<string>
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
  realpath?: (path: string) => Promise<string>
  /** 解析 npm 入口（注入便于测试）；缺省按 PATH 探测。 */
  resolveNpm?: () => Promise<NpmInvocation | null>
  /** 单次全局安装的超时；缺省 15 分钟。 */
  timeoutMs?: number
  /** npm 的工作目录；缺省用户主目录，尊重 ~/.npmrc 而不读项目 .npmrc。 */
  cwd?: string
  /** 生效的 npm registry；空值跟随系统 npm 配置。 */
  registry?: () => string | undefined
}

export interface SystemDshInstaller {
  /** 探测系统 dsh 的命令归属；npm 不可用时不可代管，但会说明是「布局命中、缺 npm」。 */
  detect(command: string): Promise<SystemDshInstall>
  /** npm 全局原位升级；只写 prefix 下的 node_modules。 */
  install(input: {
    install: Extract<SystemDshInstall, { mode: 'npm-global' }>
    version: string
    signal?: AbortSignal
    onProgress?: (detail: string) => void
  }): Promise<void>
}

export function createSystemDshInstaller(
  options: SystemDshInstallOptions = {}
): SystemDshInstaller {
  const run = options.run ?? execFileResult
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const realpathOf = options.realpath ?? realpath
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 15 * 60_000
  /**
   * detect 实际用于找 npm 的 PATH。安装子进程沿用它，否则 `#!/usr/bin/env node` 这类
   * lifecycle 脚本会按 Hub 继承的最小 PATH 解析，nvm 里的 node 找不到。
   */
  let detectedPath: string | null = null
  const resolveNpm =
    options.resolveNpm ??
    (async () => {
      const path = options.path ? await options.path() : (env.PATH ?? '')
      detectedPath = path
      return resolveSystemNpm({
        path,
        platform,
        exists,
        ...(options.realpath ? { realpath: options.realpath } : {})
      })
    })

  /** 同一进程内的全局安装串行执行：多个实例共用一份系统 dsh，不能并发写同一 prefix。 */
  let installChain: Promise<unknown> = Promise.resolve()

  const runInstall = async ({
    install,
    version,
    signal,
    onProgress
  }: Parameters<SystemDshInstaller['install']>[0]): Promise<void> => {
    const registry = options.registry?.()
    const args = [
      ...install.npm.prefixArgs,
      'install',
      '-g',
      '--prefix',
      install.prefix,
      '--no-audit',
      '--no-fund',
      '--loglevel',
      'http'
    ]
    if (registry) args.push(`--registry=${registry}`)
    args.push(`${DSH_PACKAGE_NAME}@${version}`)
    onProgress?.(
      pluginMessage('main.dsh.systemInstallStarted', {
        package: DSH_PACKAGE_NAME,
        version,
        prefix: install.prefix
      })
    )
    const result = await run(install.npm.command, args, {
      env: {
        ...env,
        ...(detectedPath === null ? {} : { PATH: detectedPath }),
        ...install.npm.env
      },
      cwd: options.cwd ?? homedir(),
      timeoutMs,
      // http 级别会逐条打印下载；放大捕获上限，避免长日志把安装本身判成失败。
      maxBuffer: 8 * 1024 * 1024,
      ...(signal ? { signal } : {})
    })
    if (result.code !== 0) throw new Error(failureDetail(result.stdout, result.stderr))
    const entry = npmGlobalEntry(install.prefix, platform)
    if (!exists(entry))
      throw new Error(pluginMessage('main.dsh.systemInstallEntryMissing', { entry }))
  }

  return {
    async detect(command) {
      let real: string
      try {
        real = await realpathOf(command)
      } catch {
        // 解析失败不猜布局：交给原安装器。
        return { mode: 'unmanaged' }
      }
      const prefix = npmGlobalPrefixFor(real, platform)
      if (prefix === null) return { mode: 'unmanaged' }
      const npm = await resolveNpm().catch(() => null)
      // 布局是 npm 全局安装、但找不到可用的系统 npm：不可代管，但原因与「不是 npm 全局安装」不同。
      if (npm === null) return { mode: 'npm-global-no-npm', prefix }
      return { mode: 'npm-global', prefix, npm }
    },

    async install({ install, version, signal, onProgress }) {
      const runOnce = (): Promise<void> =>
        runInstall({
          install,
          version,
          ...(signal ? { signal } : {}),
          ...(onProgress ? { onProgress } : {})
        })
      // 前一次失败不阻断后续请求，但每次都排在队尾执行。
      const task = installChain.then(runOnce, runOnce)
      installChain = task.catch(() => undefined)
      return task
    }
  }
}
