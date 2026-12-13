/** pnpm 入口解析、子进程环境与流式执行；不感知安装目录和版本语义。 */
import { spawn } from 'node:child_process'
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { BUNDLED_PNPM_VERSION } from '@shared/bundled-pnpm-version'
import { withPnpmVersionPin } from '../shell/bundled-pnpm'
import { killProcessGroup } from '../transport/spawn'
import { execFileResult } from './exec-file'
import type { CommandResult, CommandRunner } from './exec-file'
import { searchNodeDirs } from './node-dirs'
import { pluginMessage } from './plugin-messages'

export interface PnpmInvocation {
  /** 直接可执行的程序；Windows 不允许 .cmd/.bat。 */
  command: string
  /** 随包 native pnpm 不需要固定参数。 */
  prefixArgs: string[]
  env?: NodeJS.ProcessEnv
}

export interface BundledPnpm {
  pnpmExecutable: string
  env?: NodeJS.ProcessEnv
}

export function isNativePnpmExecutable(path: string): boolean {
  let fd: number | undefined
  try {
    if (!statSync(path).isFile()) return false
    fd = openSync(path, 'r')
    const header = Buffer.alloc(4)
    if (readSync(fd, header, 0, header.length, 0) < 4) return false
    // ELF、PE、Mach-O（含 universal）：不把旧 JS 入口或 shell launcher 当作自包含 pnpm。
    return (
      header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
      header.subarray(0, 2).equals(Buffer.from('MZ')) ||
      [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(
        header.readUInt32BE()
      )
    )
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function defaultListDir(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function isWindowsShell(command: string): boolean {
  return (
    /\.(?:cmd|bat)$/i.test(command) ||
    /^cmd(?:\.exe)?$/i.test(basename(command.replace(/\\/g, '/')))
  )
}

/** 随包 native 入口优先；开发环境仅接受同版本 native fallback，不回退到旧 JS/npm 入口。 */
export async function resolvePnpmInvocation(
  run: CommandRunner = runCommand,
  exists: (path: string) => boolean = isNativePnpmExecutable,
  bundled: BundledPnpm | null = null
): Promise<PnpmInvocation | null> {
  if (bundled !== null) {
    if (
      !exists(bundled.pnpmExecutable) ||
      (process.platform === 'win32' && isWindowsShell(bundled.pnpmExecutable))
    )
      return null
    return { command: bundled.pnpmExecutable, prefixArgs: [], env: bundled.env }
  }

  const checked = new Set<string>()
  const isPinnedFallback = async (executable: string): Promise<boolean> => {
    if (checked.has(executable) || !exists(executable)) return false
    checked.add(executable)
    try {
      const result = await run(executable, ['--version', '--pm-on-fail=ignore'], {
        env: withPnpmVersionPin(process.env),
        timeoutMs: 10_000
      })
      return result.code === 0 && result.stdout.trim() === BUNDLED_PNPM_VERSION
    } catch {
      return false
    }
  }

  const home = homedir()
  const dirs = [
    ...(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : delimiter),
    ...searchNodeDirs(home, defaultListDir)
  ].filter((dir) => dir !== '')
  if (process.platform === 'win32') {
    dirs.push(
      join(process.env['ProgramFiles'] || 'C:\\Program Files', 'nodejs'),
      join(process.env['APPDATA'] || join(home, 'AppData', 'Roaming'), 'npm')
    )
    for (const dir of [...new Set(dirs)]) {
      const executable = join(dir, 'pnpm.exe')
      if (await isPinnedFallback(executable)) return { command: executable, prefixArgs: [] }
    }
    return null
  }

  for (const dir of [...new Set(dirs)]) {
    const executable = join(dir, 'pnpm')
    if (await isPinnedFallback(executable)) return { command: executable, prefixArgs: [] }
  }
  try {
    const result = await run('which', ['pnpm'])
    const executable = result.stdout.split('\n')[0]?.trim()
    if (result.code === 0 && executable && (await isPinnedFallback(executable)))
      return { command: executable, prefixArgs: [] }
  } catch {
    // which 不可用或未找到 pnpm。
  }
  return null
}

/** 补齐 GUI 启动时缺失的 Node PATH，并阻止 pnpm 切换到外部包管理器版本。 */
export function pnpmChildEnv(
  invocation: PnpmInvocation,
  extra: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const dirs = [dirname(invocation.command), ...searchNodeDirs(homedir(), defaultListDir)]
  const inheritedPath = invocation.env?.PATH ?? process.env.PATH ?? ''
  const path = [...new Set([...dirs, ...inheritedPath.split(delimiter)].filter(Boolean))].join(
    delimiter
  )
  return withPnpmVersionPin({
    ...process.env,
    ...invocation.env,
    PATH: path,
    ...extra
  })
}

export const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'
export const COMMAND_TIMEOUT_MS = 15 * 60_000
export type { CommandResult, CommandRunner }

export const runCommand: CommandRunner = (command, args, options = {}) =>
  execFileResult(command, args, {
    env: { ...process.env, ...options.env },
    maxBuffer: 16 * 1024 * 1024,
    timeout: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
    signal: options.signal
  })

export type PnpmRunner = (
  invocation: PnpmInvocation,
  args: string[],
  options: { env: NodeJS.ProcessEnv; onLine?: (line: string) => void; signal?: AbortSignal }
) => Promise<CommandResult>

export type SpawnPnpmImpl = typeof spawn

/** stdout/stderr 独立解码与行缓冲，末尾无换行的文本同样回调。 */
function outputCollector(onLine?: (line: string) => void): {
  append: (chunk: Buffer | string) => void
  finish: () => string
} {
  const decoder = new StringDecoder('utf8')
  let output = ''
  let pending = ''
  const consume = (text: string): void => {
    output += text
    const lines = (pending + text).split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) onLine?.(line)
  }
  return {
    append: (chunk) => consume(typeof chunk === 'string' ? chunk : decoder.write(chunk)),
    finish: () => {
      consume(decoder.end())
      if (pending !== '') onLine?.(pending)
      return output
    }
  }
}

/** 流式执行 pnpm；超时/取消终止整组，启动失败或信号退出均 reject。 */
export const spawnPnpm = (
  invocation: PnpmInvocation,
  args: string[],
  options: { env: NodeJS.ProcessEnv; onLine?: (line: string) => void; signal?: AbortSignal },
  spawnImpl: SpawnPnpmImpl = spawn
): Promise<CommandResult> =>
  new Promise<CommandResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(pluginMessage('main.runtime.pnpmCancelled')))
      return
    }
    if (process.platform === 'win32' && isWindowsShell(invocation.command)) {
      reject(new Error(pluginMessage('main.runtime.pnpmShellDenied')))
      return
    }
    const child = spawnImpl(invocation.command, [...invocation.prefixArgs, ...args], {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    })
    const stdout = outputCollector(options.onLine)
    const stderr = outputCollector(options.onLine)
    let stoppedError: Error | null = null
    let forceKill: ReturnType<typeof setTimeout> | null = null
    const stop = (error: Error, graceMs: number): void => {
      if (stoppedError) return
      stoppedError = error
      killProcessGroup(child, 'SIGTERM')
      forceKill = setTimeout(() => killProcessGroup(child, 'SIGKILL'), graceMs)
      forceKill.unref?.()
    }
    const timer = setTimeout(
      () =>
        stop(
          new Error(
            pluginMessage('main.runtime.pnpmTimeout', { milliseconds: COMMAND_TIMEOUT_MS })
          ),
          5_000
        ),
      COMMAND_TIMEOUT_MS
    )
    timer.unref?.()
    const onAbort = (): void => stop(new Error(pluginMessage('main.runtime.pnpmCancelled')), 3_000)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      clearTimeout(timer)
      if (forceKill) clearTimeout(forceKill)
      options.signal?.removeEventListener('abort', onAbort)
    }
    child.stdout?.on('data', stdout.append)
    child.stderr?.on('data', stderr.append)
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    child.on('close', (code, signal) => {
      cleanup()
      const result = { code: code ?? 1, stdout: stdout.finish(), stderr: stderr.finish() }
      if (stoppedError) reject(stoppedError)
      else if (signal != null)
        reject(new Error(pluginMessage('main.runtime.pnpmSignal', { signal })))
      else resolve(result)
    })
    if (options.signal?.aborted) onAbort()
  })

/** pnpm:progress 的已就绪包身份；不把元数据或进度百分比当成下载完成。 */
export function pnpmFetchInfo(line: string): { path: string; kind: 'tarball' } | null {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return null
  const progress = event as Record<string, unknown>
  if (
    progress.name !== 'pnpm:progress' ||
    (progress.status !== 'fetched' && progress.status !== 'found_in_store') ||
    typeof progress.packageId !== 'string' ||
    progress.packageId.trim() === ''
  )
    return null
  return { path: progress.packageId, kind: 'tarball' }
}

export function tailLines(text: string, max: number): string {
  return text.trim().split('\n').slice(-max).join('\n')
}
