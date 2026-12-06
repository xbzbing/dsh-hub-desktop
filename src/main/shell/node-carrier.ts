import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import type { Stats } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'

export interface NodeCarrierSpec {
  /** 主进程私有 dataRoot 下的目录，不得指向安装目录或系统目录。 */
  binDir: string
  /** nodeModeExecutable() 解析的可信宿主可执行文件路径。 */
  nodeCommand: string
  /** 文本生成测试的显式平台；缺省使用当前平台。 */
  platform?: NodeJS.Platform
}

const POSIX_PREFIX = '#!/bin/sh\n# dsh-hub node carrier v1\nexport ELECTRON_RUN_AS_NODE=1\nexec '
const POSIX_SUFFIX = ' "$@"\n'
const WINDOWS_PREFIX = [
  '@echo off',
  'rem dsh-hub node carrier v1',
  'setlocal DisableDelayedExpansion',
  'set "ELECTRON_RUN_AS_NODE=1"',
  ''
].join('\r\n')
const WINDOWS_SUFFIX = ' %*\r\n'
// 模板只包含固定脚本和宿主路径；上限容纳长路径，同时限制同步读取和解析的内存。
const MAX_CARRIER_BYTES = 64 * 1024

function validateCommand(command: string, windows: boolean): void {
  if (command.trim() === '' || /[\r\n\0]/.test(command)) {
    throw new Error('Invalid node carrier command: empty or contains a line break/NUL')
  }
  // Windows 文件名不能包含双引号；拒绝它比依赖 CMD 不可靠的引号转义更安全。
  if (windows && command.includes('"')) {
    throw new Error('Invalid node carrier command: Windows executable path contains a quote')
  }
  if (Buffer.byteLength(command) > MAX_CARRIER_BYTES) {
    throw new Error('Node carrier command is too large')
  }
}

function carrierText(command: string, windows: boolean): string {
  const escaped = windows ? command.replace(/%/g, '%%') : command.replace(/[$`"\\]/g, '\\$&')
  return windows
    ? `${WINDOWS_PREFIX}"${escaped}"${WINDOWS_SUFFIX}`
    : `${POSIX_PREFIX}"${escaped}"${POSIX_SUFFIX}`
}

function isOwnedCarrier(text: string, windows: boolean): boolean {
  const prefix = windows ? WINDOWS_PREFIX : POSIX_PREFIX
  const suffix = windows ? WINDOWS_SUFFIX : POSIX_SUFFIX
  if (!text.startsWith(prefix) || !text.endsWith(suffix)) return false
  const quoted = text.slice(prefix.length, -suffix.length)
  const pattern = windows ? /^"([^"\r\n]*)"$/ : /^"((?:[^"\\\r\n]|\\[$`"\\])*)"$/
  const match = pattern.exec(quoted)
  if (!match) return false
  const command = windows ? match[1]!.replace(/%%/g, '%') : match[1]!.replace(/\\([$`"\\])/g, '$1')
  try {
    validateCommand(command, windows)
    return carrierText(command, windows) === text
  } catch {
    return false
  }
}

function ensureDirectory(directory: string): void {
  const parent = dirname(directory)
  if (parent !== directory) ensureDirectory(parent)
  try {
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Unsafe node carrier directory: ${directory}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    mkdirSync(directory, { mode: 0o700 })
  }
}

interface CarrierSnapshot {
  info: Stats
  text: string
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function safeFile(info: Stats, file: string): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Error(`Unsafe node carrier file: ${file}`)
  }
  if (info.size > MAX_CARRIER_BYTES) {
    throw new Error(`Node carrier file is too large: ${file}`)
  }
}

function readOwnedCarrier(file: string, windows: boolean): CarrierSnapshot | undefined {
  let before: Stats
  try {
    before = lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  safeFile(before, file)
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    safeFile(opened, file)
    if (!sameIdentity(opened, before)) {
      throw new Error(`Node carrier file changed while opening: ${file}`)
    }
    // 多读一个字节检测读取期间增长的文件，绝不按外部文件长度分配或无界读取。
    const buffer = Buffer.alloc(MAX_CARRIER_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length)
      if (count === 0) break
      length += count
    }
    if (length > MAX_CARRIER_BYTES) throw new Error(`Node carrier file is too large: ${file}`)
    const after = fstatSync(fd)
    safeFile(after, file)
    if (
      length !== opened.size ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    ) {
      throw new Error(`Node carrier file changed while reading: ${file}`)
    }
    const text = buffer.toString('utf8', 0, length)
    if (!isOwnedCarrier(text, windows)) {
      throw new Error(`Refusing to overwrite an unowned node carrier: ${file}`)
    }
    const current = lstatSync(file)
    safeFile(current, file)
    if (
      !sameIdentity(current, after) ||
      current.size !== after.size ||
      current.mtimeMs !== after.mtimeMs ||
      current.ctimeMs !== after.ctimeMs
    ) {
      throw new Error(`Node carrier file replaced while reading: ${file}`)
    }
    return { info: after, text }
  } finally {
    closeSync(fd)
  }
}

/** 只移除由当前调用创建且身份仍相同的目录项；不跟随或移除后来替换的陌生文件。 */
function removeCreatedFile(file: string, identity: Stats): void {
  try {
    const current = lstatSync(file)
    if (current.isFile() && !current.isSymbolicLink() && sameIdentity(current, identity)) {
      unlinkSync(file)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * 物化生命周期脚本的 node 兜底并返回文件路径。调用方应将 binDir 后置到真实 Node 和 PATH
 * 之后，不替代用户的 Node。Windows node.cmd 仅供 shell 脚本，不能直接传给 execFile，
 * 也不能保证所有 spawn('node') 形式；其执行行为须由 Windows 环境单独验证。
 *
 * 拒绝目录 symlink（含 Node 能识别的 junction）与陌生文件；私有 dataRoot 必须由宿主保证。
 * Node 的文件 API 没有按 inode 条件执行的 rename/unlink，不能消除身份检查后的并发替换，
 * 也不能识别所有 Windows reparse point；目录不得允许不可信进程写入。
 */
export function materializeNodeCarrier(spec: NodeCarrierSpec): string {
  const windows = (spec.platform ?? process.platform) === 'win32'
  validateCommand(spec.nodeCommand, windows)
  if (spec.binDir.trim() === '' || /[\r\n\0]/.test(spec.binDir)) {
    throw new Error('Invalid node carrier directory')
  }
  const text = carrierText(spec.nodeCommand, windows)
  if (Buffer.byteLength(text) > MAX_CARRIER_BYTES)
    throw new Error('Node carrier template is too large')
  const binDir = resolve(spec.binDir)
  ensureDirectory(binDir)
  const file = join(binDir, windows ? 'node.cmd' : 'node')
  const previous = readOwnedCarrier(file, windows)
  const temporary = join(binDir, `.node-carrier-${randomUUID()}.tmp`)
  const noFollow = constants.O_NOFOLLOW ?? 0
  let identity: Stats | undefined
  let createdTarget = false
  try {
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o700
    )
    try {
      identity = fstatSync(fd)
      safeFile(identity, temporary)
      const content = Buffer.from(text)
      let offset = 0
      while (offset < content.length) {
        const written = writeSync(fd, content, offset, content.length - offset, offset)
        if (written === 0) throw new Error(`Unable to write node carrier: ${temporary}`)
        offset += written
      }
      ftruncateSync(fd, content.length)
      if (!windows) fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
    ensureDirectory(binDir)
    const staged = readOwnedCarrier(temporary, windows)
    if (!staged || !sameIdentity(staged.info, identity) || staged.text !== text) {
      throw new Error(`Node carrier temporary file changed: ${temporary}`)
    }
    if (previous) {
      const current = readOwnedCarrier(file, windows)
      if (
        !current ||
        !sameIdentity(current.info, previous.info) ||
        current.text !== previous.text
      ) {
        throw new Error(`Node carrier file changed before publishing: ${file}`)
      }
      // 同目录 rename 原子替换已核验模板；发布前失败不会改变旧 carrier。
      renameSync(temporary, file)
    } else {
      // link 排他创建，不覆盖在检查后出现的陌生目标。撤去临时链接后目标仍为单链接文件。
      linkSync(temporary, file)
      createdTarget = true
      removeCreatedFile(temporary, identity)
    }
  } catch (error) {
    if (createdTarget && identity) removeCreatedFile(file, identity)
    throw error
  } finally {
    if (identity) removeCreatedFile(temporary, identity)
  }
  return file
}
