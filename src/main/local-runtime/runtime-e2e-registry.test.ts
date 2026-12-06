import { randomUUID } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveE2ERuntimeRegistry, type E2ERuntimeRegistryOptions } from './runtime-e2e-registry'

const projectRoot = realpathSync(process.cwd())
const owned: string[] = []
let options: E2ERuntimeRegistryOptions

beforeEach(() => {
  mkdirSync(join(projectRoot, 'hub-data'), { recursive: true })
  const dataRoot = mkdtempSync(join(projectRoot, 'hub-data', 'e2e-runtime-registry-'))
  owned.push(dataRoot)
  options = { projectRoot, dataRoot, dataDir: dataRoot, enabled: true, packaged: false }
  writeFileSync(join(dataRoot, 'runtime-registry.json'), '{"registry":"http://127.0.0.1:32123/"}')
})

afterEach(() => {
  for (const dir of owned.splice(0)) {
    expect(realpathSync(dir)).toBe(dir)
    expect(dir.startsWith(join(projectRoot, 'hub-data', 'e2e-runtime-registry-'))).toBe(true)
    rmSync(dir, { recursive: true })
  }
})

describe('resolveE2ERuntimeRegistry', () => {
  it('仅接受隔离目录固定文件中的 IPv4 loopback HTTP 源', () => {
    expect(resolveE2ERuntimeRegistry(options)).toBe('http://127.0.0.1:32123/')
    for (const port of [1, 65535]) {
      writeFileSync(
        join(options.dataRoot, 'runtime-registry.json'),
        JSON.stringify({ registry: `http://127.0.0.1:${port}/` })
      )
      expect(resolveE2ERuntimeRegistry(options)).toBe(`http://127.0.0.1:${port}/`)
    }
  })

  it('正式包或关闭开关时不读取任何路径', () => {
    const nonexistent = { ...options, dataRoot: '/does/not/exist', projectRoot: '/missing' }
    expect(resolveE2ERuntimeRegistry({ ...nonexistent, packaged: true })).toBeUndefined()
    expect(resolveE2ERuntimeRegistry({ ...nonexistent, enabled: false })).toBeUndefined()
  })

  it('显式启用时拒绝缺失/不同的 dataDir 与非 E2E 目录', () => {
    expect(() => resolveE2ERuntimeRegistry({ ...options, dataDir: undefined })).toThrow()
    expect(() => resolveE2ERuntimeRegistry({ ...options, dataDir: projectRoot })).toThrow()
    expect(() => resolveE2ERuntimeRegistry({ ...options, dataRoot: projectRoot })).toThrow()
  })

  it('缺失、损坏或超过 4KiB 的配置失败而不回退公网', () => {
    const path = join(options.dataRoot, 'runtime-registry.json')
    for (const value of ['{', '[]', '{}', '{"registry":12}', ' '.repeat(4097)]) {
      writeFileSync(path, value)
      expect(() => resolveE2ERuntimeRegistry(options)).toThrow()
    }
    rmSync(path)
    expect(() => resolveE2ERuntimeRegistry(options)).toThrow()
    mkdirSync(path)
    expect(() => resolveE2ERuntimeRegistry(options)).toThrow()
  })

  it.each([
    'https://127.0.0.1:1234/',
    'http://localhost:1234/',
    'http://[::1]:1234/',
    'http://127.0.0.2:1234/',
    'http://127.0.0.1:0/',
    'http://127.0.0.1:65536/',
    'http://127.0.0.1:1234',
    'http://user@127.0.0.1:1234/',
    'http://127.0.0.1:1234/path',
    'http://127.0.0.1:1234/?x=1',
    'http://127.0.0.1:1234/#fragment',
    'http://2130706433:1234/'
  ])('拒绝非严格 loopback 源 %s', (registry) => {
    writeFileSync(join(options.dataRoot, 'runtime-registry.json'), JSON.stringify({ registry }))
    expect(() => resolveE2ERuntimeRegistry(options)).toThrow()
  })

  it('不允许文件 symlink 或跨目录 symlink/junction', () => {
    const target = join(options.dataRoot, `owned-${randomUUID()}.json`)
    writeFileSync(target, '{"registry":"http://127.0.0.1:32123/"}')
    const path = join(options.dataRoot, 'runtime-registry.json')
    rmSync(path)
    // Windows CI 的文件 symlink 需要额外权限；目录 junction 可在普通用户下核验边界。
    if (process.platform !== 'win32') {
      symlinkSync(target, path)
      expect(() => resolveE2ERuntimeRegistry(options)).toThrow()
    }
    const alias = join(options.dataRoot, 'alias')
    symlinkSync(options.dataRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() =>
      resolveE2ERuntimeRegistry({ ...options, dataRoot: alias, dataDir: alias })
    ).toThrow()
    const siblingAlias = join(projectRoot, 'hub-data', `e2e-runtime-registry-alias-${randomUUID()}`)
    symlinkSync(options.dataRoot, siblingAlias, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      expect(() =>
        resolveE2ERuntimeRegistry({ ...options, dataRoot: siblingAlias, dataDir: siblingAlias })
      ).toThrow()
    } finally {
      rmSync(siblingAlias)
    }
  })

  it('不接受多个硬链接的配置文件', () => {
    linkSync(
      join(options.dataRoot, 'runtime-registry.json'),
      join(options.dataRoot, 'hardlink.json')
    )
    expect(() => resolveE2ERuntimeRegistry(options)).toThrow()
  })
})
