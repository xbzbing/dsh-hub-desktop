import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export interface E2ERuntimeRegistryOptions {
  dataRoot: string
  /** 显式 DSH_HUB_DATA_DIR；不能用默认 userData 代替。 */
  dataDir: string | undefined
  projectRoot: string
  packaged: boolean
  /** 仅 DSH_HUB_E2E_RUNTIME_REGISTRY === '1' 时启用。 */
  enabled: boolean
}

/**
 * 隔离 E2E 专用 loopback registry。正式包永不读取此文件；显式启用后任何无效输入
 * 都抛错，不能静默回落到公网 registry。用户设置的 HTTPS 源不经过此入口。
 */
export function resolveE2ERuntimeRegistry(options: E2ERuntimeRegistryOptions): string | undefined {
  if (!options.enabled || options.packaged) return undefined
  const invalid = (): never => {
    throw new Error('Invalid isolated E2E runtime registry')
  }
  if (!options.dataDir) invalid()
  const project = realpathSync(options.projectRoot)
  const root = resolve(options.dataRoot)
  const data = resolve(options.dataDir!)
  if (
    dirname(root) !== join(project, 'hub-data') ||
    !/^e2e-[A-Za-z0-9_-]+$/.test(basename(root)) ||
    realpathSync(root) !== root ||
    realpathSync(data) !== root ||
    !lstatSync(root).isDirectory()
  )
    invalid()

  const path = join(root, 'runtime-registry.json')
  const before = lstatSync(path)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 4096)
    invalid()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let text: string
  try {
    const opened = fstatSync(fd)
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size > 4096
    )
      invalid()
    const bytes = Buffer.alloc(4097)
    const length = readSync(fd, bytes, 0, bytes.length, 0)
    if (length > 4096) invalid()
    text = bytes.subarray(0, length).toString('utf8')
  } finally {
    closeSync(fd)
  }
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 1 || typeof record.registry !== 'string') invalid()
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(record.registry as string)
  if (!match || Number(match[1]) > 65535) invalid()
  return record.registry as string
}
