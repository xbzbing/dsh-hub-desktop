/**
 * dsh 命令行形态判定：定位真实入口与选定的 profile。
 *
 * 只回答「命令行长什么样」，不碰进程表、不碰端口 —— 进程表与端口的判定在
 * `dsh-processes.ts` 与 `listening-ports.ts`。全部是纯函数，便于穷举测试。
 *
 * 认得的形态：
 * - `dsh web …` —— 旧形态，web 是位置参数；
 * - `dsh --profile web …` / `dsh --profile=web …` —— 当前形态；
 * - 入口可以是 `…/dsh`、`…/dsh.js`、`…/@deepseek-ai/dsh/lib/bin.js`。
 *
 * **不认 dush / duush 包装器**：它们自己 spawn 一个 dsh 子进程去提供工作区，
 * 监听端口由那个 dsh 持有；包装器自己可能另开本地服务端口（登录、采集等），
 * 把它当可接管对象会把用户引到错误的端口上。dush/duush 因此是被间接支持的 ——
 * 它们拉起的那个 dsh 进程会被认出来。
 */

/**
 * 判断一个命令行 token 是不是 dsh 入口脚本。
 *
 * 只认真正的 dsh:`…/dsh`、`…/dsh.js`、以及 npm 全局包的 `@deepseek-ai/dsh/lib/bin.js`。
 * 以「token 结尾」判定而非「包含」:`dsh-hub-desktop/out/main/index.js` 目录名带 dsh
 * 也不能被当成入口。
 */
function isDshEntryToken(token: string): boolean {
  const normalized = token.replace(/\\/g, '/')
  if (normalized.endsWith('/@deepseek-ai/dsh/lib/bin.js')) return true
  return (
    normalized === 'dsh' ||
    normalized === 'dsh.js' ||
    normalized.endsWith('/dsh') ||
    normalized.endsWith('/dsh.js')
  )
}

function executableName(token: string): string {
  return (token.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase()
}

const NODE_MODE_EXECUTABLE_NAMES = new Set([
  'node',
  'node.exe',
  'electron',
  'electron.exe',
  'electron helper',
  'dsh hub',
  'dsh hub.exe',
  'dsh hub helper'
])

/** 只识别 Node、Electron 与本产品的纯 Node carrier；不从命令行推断运行环境。 */
function nodeModeExecutableEnd(tokens: string[]): number | null {
  let executable = ''
  let matched: number | null = null
  for (let end = 0; end < tokens.length; end += 1) {
    const token = tokens[end] ?? ''
    if (token.startsWith('-') || (end > 0 && /^(?:\/|[A-Za-z]:[\\/])/.test(token))) break
    executable += `${end === 0 ? '' : ' '}${token}`
    if (NODE_MODE_EXECUTABLE_NAMES.has(executableName(executable))) matched = end
    if (/\.(?:[cm]?js|exe)$/i.test(executable)) break
  }
  return matched
}

/**
 * 排除 shell / grep 包装行:它们把 `dsh web` 当参数,直接匹配会误报。
 *
 * 按**词**判定而非子串:`--patch /tmp/my-grep.yml` 里的 "grep" 不是 grep 命令,
 * 不能因此把真的 dsh 进程排除掉。
 */
function isShellWrapper(tokens: string[]): boolean {
  const first = executableName(tokens[0] ?? '')
  if (
    [
      'bash',
      'sh',
      'zsh',
      'fish',
      'ps',
      'grep',
      'pgrep',
      'rg',
      'cmd.exe',
      'powershell.exe',
      'pwsh',
      'pwsh.exe'
    ].includes(first)
  )
    return true
  // 绝对路径形态的包装器(/usr/bin/pgrep -f …/dsh web):命令词出现在中间位置。
  // 只看 dsh 入口之前的那一段:入口之后的 token 是 dsh 自己的参数,
  // `--patch /home/u/grep` 这类取值不能把整个进程误判成 grep 包装行。
  const entryIndex = tokens.findIndex((token) => isDshEntryToken(token))
  const head = entryIndex < 0 ? tokens : tokens.slice(0, entryIndex)
  return head.some((token) => {
    const base = token.replace(/\\/g, '/').split('/').pop() ?? ''
    return base === 'grep' || base === 'pgrep'
  })
}

/**
 * 从真实 dsh 入口之后提取 profile；显式选择优先于旧的位置参数。
 *
 * 形态:
 * - `dsh web …` —— 旧形态,web 是位置参数;
 * - `dsh --profile web …` / `dsh --profile=web …` —— 当前形态;
 * - `dsh plugin --profile web …` —— 插件管理命令,不提供工作区,必须排除
 *   (Hub 自己执行插件命令也走这个形态)。
 */
function profileOfArgs(args: string[]): string | null {
  if (args[0] === 'plugin') return null
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (arg === '--profile') {
      const value = args[i + 1] ?? ''
      return value !== '' && !value.startsWith('-') ? value : null
    }
    if (arg.startsWith('--profile=')) return arg.slice('--profile='.length) || null
  }
  const legacy = args[0]
  return legacy !== undefined && !legacy.startsWith('-') ? legacy : null
}

/** ps 的命令字符串可能不为路径内空格加引号；只合并当前入口路径的片段。 */
function argsAfterDshEntry(tokens: string[], start: number): string[] | null {
  let entry = tokens[start] ?? ''
  if (isDshEntryToken(entry)) return tokens.slice(start + 1)
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(entry)) return null
  for (let end = start + 1; end < tokens.length; end += 1) {
    const next = tokens[end] ?? ''
    if (
      /\.(?:[cm]?js|exe)$/i.test(entry) ||
      next.startsWith('-') ||
      /^(?:\/|[A-Za-z]:[\\/])/.test(next)
    )
      return null
    entry += ` ${next}`
    if (isDshEntryToken(entry)) return tokens.slice(end + 1)
  }
  return null
}

/** 只把可执行文件或 Node 的入口脚本当 dsh，不匹配其它程序的命令参数。 */
function findDshArgs(command: string): string[] | null {
  const tokens = (command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((token) =>
    token.replace(
      /"([^"]*)"|'([^']*)'/g,
      (_match, quoted: string | undefined, single: string | undefined) => quoted ?? single ?? ''
    )
  )
  if (isShellWrapper(tokens)) return null
  const carrierEnd = nodeModeExecutableEnd(tokens)
  if (carrierEnd === null) return argsAfterDshEntry(tokens, 0)
  for (let i = carrierEnd + 1; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (
      /^-(?:e|p)/.test(token) ||
      ['--eval', '--print'].includes(token) ||
      /^(?:--eval|--print)=/.test(token)
    )
      return null
    if (
      [
        '-r',
        '--require',
        '--import',
        '--loader',
        '--experimental-loader',
        '-C',
        '--conditions'
      ].includes(token)
    ) {
      i += 1
      continue
    }
    if (token === '--') return argsAfterDshEntry(tokens, i + 1)
    if (token.startsWith('-')) continue
    return argsAfterDshEntry(tokens, i)
  }
  return null
}

/** 命令行的 profile 选择只提供可能占用证据，不证明实际 DSH_HOME。 */
export function dshProfileOf(command: string): string | null {
  const args = findDshArgs(command)
  return args === null ? null : profileOfArgs(args)
}

/** 定位 dsh web 调用；非 web profile、包装行或插件管理命令返回 null。 */
export function findDshWebArgs(command: string): string[] | null {
  const args = findDshArgs(command)
  return args !== null && profileOfArgs(args)?.toLowerCase() === 'web' ? args : null
}

/** 取 `--patch <v>` / `--patch=<v>` 的值;没有返回 null */
export function patchOf(command: string): string | null {
  const spaced = /(?:^|\s)--patch(?:=|\s+)(\S+)/.exec(command)
  const raw = spaced?.[1]
  if (raw) return raw
  return null
}

/** 取 `--port <v>` / `--port=<v>` 的值;没有/非法返回 null(端口还会由 lsof 兜底) */
export function portOf(command: string): number | null {
  const spaced = /(?:^|\s)--port(?:=|\s+)(\d{1,5})(?:\s|$)/.exec(command)
  const raw = spaced?.[1]
  if (!raw) return null
  const port = Number(raw)
  return port >= 1 && port <= 65_535 ? port : null
}
