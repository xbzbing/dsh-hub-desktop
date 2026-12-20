import { constants, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BUNDLED_PNPM_PACKAGE_MANAGER } from '@shared/bundled-pnpm-version'
import type { MessageKey } from '@shared/i18n/messages'
import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'

const MAX_METADATA_BYTES = 1024 * 1024
const FIELDS = new Set(['packageManager', 'layoutVersion', 'storeDir', 'nodeLinker'])
const COMPATIBLE_PACKAGE_MANAGERS = new Set([
  'pnpm@12.5.1',
  'pnpm@12.26.0',
  'pnpm@12.29.0',
  BUNDLED_PNPM_PACKAGE_MANAGER
])

function denied(reason: Extract<MessageKey, `main.runtime.profile.reason.${string}`>): never {
  throw new InstanceStoreError(
    'invalid-state',
    pluginMessage('main.runtime.profile.denied', { reason: pluginMessage(reason) })
  )
}

async function maybeStat(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/** 不跟随 metadata symlink；即使另一进程增长文件，也只读取固定上限。 */
async function readMetadata(path: string, before: Stats): Promise<string> {
  if (!before.isFile() || before.size === 0 || before.size > MAX_METADATA_BYTES)
    denied('main.runtime.profile.reason.metadataInvalid')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || !sameFile(before, opened) || opened.size !== before.size)
      denied('main.runtime.profile.reason.metadataChanged')
    const buffer = Buffer.alloc(MAX_METADATA_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    const after = await handle.stat()
    const current = await lstat(path)
    if (
      length > MAX_METADATA_BYTES ||
      length !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      current.isSymbolicLink() ||
      !sameFile(before, current)
    )
      denied('main.runtime.profile.reason.metadataChangedOrTooLarge')
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))
  } finally {
    await handle.close()
  }
}

function parseJson(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    denied('main.runtime.profile.reason.metadataRootObject')
  // JSON.parse 会覆盖重复 key；在已验证的 JSON token 上额外检查每个对象的 key。
  const tokens =
    text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g) ??
    []
  const stack: (Set<string> | null)[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token === '{' || token === '[') {
      stack.push(token === '{' ? new Set() : null)
      if (stack.length > 32) denied('main.runtime.profile.reason.metadataTooDeep')
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const key = JSON.parse(token) as string
      const keys = stack.at(-1)
      if (!keys || keys.has(key)) denied('main.runtime.profile.reason.metadataDuplicateFields')
      keys.add(key)
      if (stack.length !== 1 && FIELDS.has(key))
        denied('main.runtime.profile.reason.metadataNestedFields')
    }
  }
  return value as Record<string, unknown>
}

/** 只接受根级单行 scalar YAML；复杂 YAML 不进行推测或宽松解析。 */
function parseScalarYaml(text: string): Record<string, unknown> {
  const value: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z][A-Za-z0-9]*):[ \t]+(.+?)\s*$/.exec(line)
    if (!match) denied('main.runtime.profile.reason.yamlStructureUnsupported')
    const key = match[1]!
    const raw = match[2]!
    if (Object.hasOwn(value, key)) denied('main.runtime.profile.reason.metadataDuplicateFields')
    let scalar: unknown
    if (/^"(?:[^"\\]|\\.)*"$/.test(raw)) scalar = JSON.parse(raw)
    else if (/^'(?:[^']|'')*'$/.test(raw)) scalar = raw.slice(1, -1).replaceAll("''", "'")
    else {
      if (!/^[A-Za-z0-9_@./:\\+-]+$/.test(raw))
        denied('main.runtime.profile.reason.yamlScalarUnsupported')
      scalar = /^(?:0|[1-9]\d*)$/.test(raw) ? Number(raw) : raw
    }
    value[key] = scalar
  }
  return value
}

function assertMetadata(text: string): void {
  const metadata = text.trimStart().startsWith('{') ? parseJson(text) : parseScalarYaml(text)
  if (
    typeof metadata.packageManager !== 'string' ||
    !COMPATIBLE_PACKAGE_MANAGERS.has(metadata.packageManager)
  )
    denied('main.runtime.profile.reason.packageManagerUnconfirmed')
  if (metadata.layoutVersion !== 5) denied('main.runtime.profile.reason.layoutVersionUnconfirmed')
  if (metadata.nodeLinker !== 'hoisted' && metadata.nodeLinker !== 'isolated')
    denied('main.runtime.profile.reason.nodeLinkerUnconfirmed')
  if (
    typeof metadata.storeDir !== 'string' ||
    !/^(?:\/|[A-Za-z]:[\\/])[^\r\n\0]*[\\/]v11[\\/]?$/.test(metadata.storeDir)
  )
    denied('main.runtime.profile.reason.storeVersionUnconfirmed')
}

/**
 * 从 dsh 入口推导可信 Host 的 node_modules 目录，供无 metadata 的 profile 链接校验。
 * 入口与目录都按原生 realpath 规范化，与官方 operations 的真实入口口径一致。
 * 没有可验证的 Host 提供目录时返回 undefined，既有链接按未知布局拒绝，空目录仍可首装。
 */
export function resolveHostModulesDir(entry: string): string | undefined {
  try {
    const packageDir = dirname(dirname(realpathSync.native(entry)))
    const manifestPath = join(packageDir, 'package.json')
    const info = lstatSync(manifestPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_METADATA_BYTES) return undefined
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (
      manifest === null ||
      typeof manifest !== 'object' ||
      Array.isArray(manifest) ||
      (manifest as Record<string, unknown>).name !== '@deepseek-ai/dsh'
    )
      return undefined
    const modules = join(packageDir, 'node_modules')
    return lstatSync(modules).isDirectory() ? realpathSync.native(modules) : undefined
  } catch {
    return undefined
  }
}

export interface NativePnpmProfileOptions {
  /** 主进程从已解析的 DSH 安装位置提供；不接受 profile 元数据中的路径。 */
  hostModulesDir?: string
}

/** 无安装元数据时，非空目录必须全部是指向可信 Host 同名包的链接。 */
async function assertHostLinks(modules: string, hostModulesDir?: string): Promise<void> {
  let count = 0
  const assertLink = async (name: string, host: string): Promise<void> => {
    if (++count > 10_000) denied('main.runtime.profile.reason.modulesTooMany')
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name))
      denied('main.runtime.profile.reason.modulesUnknownContent')
    const path = join(modules, name)
    const info = await lstat(path)
    if (!info.isSymbolicLink()) denied('main.runtime.profile.reason.modulesNonHostLinks')
    const target = await realpath(path)
    const expected = await realpath(join(host, name))
    if (target !== expected || !(await lstat(target)).isDirectory())
      denied('main.runtime.profile.reason.modulesNonHostLinks')
  }
  for await (const entry of await opendir(modules)) {
    if (!hostModulesDir) denied('main.runtime.profile.reason.metadataMissingNonEmpty')
    if (entry.isDirectory() && /^@[a-z0-9][a-z0-9._-]*$/.test(entry.name)) {
      const scope = join(modules, entry.name)
      const before = await lstat(scope)
      const startCount = count
      for await (const child of await opendir(scope))
        await assertLink(`${entry.name}/${child.name}`, hostModulesDir)
      const after = await lstat(scope)
      if (count === startCount || !sameFile(before, after) || before.mtimeMs !== after.mtimeMs)
        denied('main.runtime.profile.reason.scopeChangedOrEmpty')
    } else {
      await assertLink(entry.name, hostModulesDir)
    }
  }
}

/**
 * 只读前置闸门；仅在 pnpm 变更前调用，并由调用方保持 profile 写入互斥。
 * 缺失或空 node_modules 允许首装；未知既有布局失败关闭，不清理或迁移任何路径。
 * 此检查防止不兼容布局触发自动重建；不是对恶意同 UID 写入者的完整安全证明。
 */
export async function assertNativePnpmProfile(
  dir: string,
  options: NativePnpmProfileOptions = {}
): Promise<void> {
  try {
    const modules = join(dir, 'node_modules')
    const before = await maybeStat(modules)
    if (before === null) return
    if (!before.isDirectory() || before.isSymbolicLink())
      denied('main.runtime.profile.reason.modulesNotDirectory')
    const path = join(modules, '.modules.yaml')
    const metadata = await maybeStat(path)
    if (metadata === null) await assertHostLinks(modules, options.hostModulesDir)
    else assertMetadata(await readMetadata(path, metadata))
    const after = await lstat(modules)
    if (!after.isDirectory() || !sameFile(before, after) || before.mtimeMs !== after.mtimeMs)
      denied('main.runtime.profile.reason.modulesChanged')
  } catch (error) {
    if (error instanceof InstanceStoreError) throw error
    denied('main.runtime.profile.reason.layoutUnreadable')
  }
}
