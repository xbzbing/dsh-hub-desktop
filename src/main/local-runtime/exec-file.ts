/**
 * 本机子进程的统一执行与退出码映射。映射口径只此一份，避免各调用点分歧：
 * - 启动失败（`error.code` 为字符串错误码，如 ENOENT / EACCES）→ reject
 * - 超时或被信号终止（`killed` / `signal`）→ reject，绝不折算成 `code: 0` 成功
 * - 正常退出（含非零退出码）→ resolve，由调用方按退出码判断成败
 */
import { execFile } from 'node:child_process'
import type { ExecFileOptions } from 'node:child_process'

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export interface CommandRunOptions {
  env?: NodeJS.ProcessEnv
  /** 子进程工作目录；缺省沿用当前进程目录。 */
  cwd?: string
  /** 捕获输出的上限（字节）；缺省沿用 Node 的 1 MiB，长日志需显式放大。 */
  maxBuffer?: number
  /** 本次执行的超时（毫秒）；不传则由调用方实现决定默认值。 */
  timeoutMs?: number
  signal?: AbortSignal
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandRunOptions
) => Promise<CommandResult>

/** 执行 `command args` 并按上述口径映射结果。 */
export function execFileResult(
  command: string,
  args: string[],
  options: ExecFileOptions = {}
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    // windowsHide：Windows 下被调起的控制台程序（node.exe、where.exe 等）默认会闪现控制台窗口，
    // 统一隐藏；调用方显式传入 false 可覆盖（当前无此需求，仅作可测试性保留）。
    const finalOptions: ExecFileOptions =
      options.windowsHide === undefined ? { ...options, windowsHide: true } : options
    execFile(command, args, finalOptions, (error, stdout, stderr) => {
      if (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (typeof errCode === 'string') {
          reject(error)
          return
        }
        if (error.killed || error.signal != null) {
          reject(error)
          return
        }
        resolve({
          code: typeof errCode === 'number' ? errCode : 1,
          stdout: String(stdout),
          stderr: String(stderr)
        })
        return
      }
      resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}
