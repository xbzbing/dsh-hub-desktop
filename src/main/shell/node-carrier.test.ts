import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  fchmodSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { materializeNodeCarrier } from './node-carrier'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    writeSync: vi.fn(actual.writeSync),
    fchmodSync: vi.fn(actual.fchmodSync),
    ftruncateSync: vi.fn(actual.ftruncateSync),
    readFileSync: vi.fn(actual.readFileSync),
    readSync: vi.fn(actual.readSync),
    renameSync: vi.fn(actual.renameSync),
    unlinkSync: vi.fn(actual.unlinkSync)
  }
})

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs')

function failOnce(operation: string): void {
  if (operation === 'partial-write') {
    vi.mocked(writeSync).mockImplementationOnce((fd, data) => {
      actualFs.writeSync(fd, Buffer.from(data).subarray(0, 7))
      throw new Error('partial-write fault')
    })
  } else {
    const method =
      operation === 'chmod' ? fchmodSync : operation === 'truncate' ? ftruncateSync : renameSync
    vi.mocked(method).mockImplementationOnce(() => {
      throw new Error(`${operation} fault`)
    })
  }
}

const roots: string[] = []
function workDir(): string {
  // /var 或 /tmp 在部分 POSIX 系统上是系统 symlink；测试根使用其规范路径。
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-node-carrier-'))
  roots.push(root)
  return root
}

afterEach(() => {
  vi.resetAllMocks()
  for (const root of roots.splice(0)) {
    // 仅删除本测试由 mkdtemp 返回、且仍为同一规范目录的精确根。
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) {
      throw new Error(`Unsafe node carrier test cleanup: ${root}`)
    }
    rmSync(root, { recursive: true, force: true })
  }
})

describe('materializeNodeCarrier', () => {
  it('物化可执行 POSIX carrier，固定 Node 模式并幂等更新宿主路径', () => {
    const binDir = join(workDir(), 'private', 'node-bin')
    const carrier = materializeNodeCarrier({
      binDir,
      nodeCommand: '/first/helper',
      platform: 'linux'
    })
    expect(carrier).toBe(join(binDir, 'node'))
    expect(readFileSync(carrier, 'utf8')).toContain('export ELECTRON_RUN_AS_NODE=1\n')
    if (process.platform !== 'win32') expect(lstatSync(carrier).mode & 0o777).toBe(0o700)
    expect(materializeNodeCarrier({ binDir, nodeCommand: '/new/helper', platform: 'linux' })).toBe(
      carrier
    )
    const updated = readFileSync(carrier, 'utf8')
    expect(updated).toContain('exec "/new/helper" "$@"\n')
    expect(updated).not.toContain('/first/helper')
  })

  it('生成 Windows shell 兜底文本、转义百分号并关闭 delayed expansion', () => {
    const binDir = join(workDir(), 'node-bin')
    const nodeCommand = 'C:\\Apps\\100% & !helper!\\Electron Helper.exe'
    const carrier = materializeNodeCarrier({ binDir, nodeCommand, platform: 'win32' })
    expect(carrier).toBe(join(binDir, 'node.cmd'))
    expect(readFileSync(carrier, 'utf8')).toBe(
      [
        '@echo off',
        'rem dsh-hub node carrier v1',
        'setlocal DisableDelayedExpansion',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"C:\\Apps\\100%% & !helper!\\Electron Helper.exe" %*',
        ''
      ].join('\r\n')
    )
    materializeNodeCarrier({ binDir, nodeCommand: 'C:\\Short\\helper.exe', platform: 'win32' })
    expect(readFileSync(carrier, 'utf8')).toContain('"C:\\Short\\helper.exe" %*\r\n')
    expect(readFileSync(carrier, 'utf8')).not.toContain('100%%')
  })

  it.each(['partial-write', 'chmod', 'truncate'])(
    '首次 %s 失败不留半成品，允许重试',
    (operation) => {
      const binDir = join(workDir(), 'node-bin')
      const spec = { binDir, nodeCommand: '/helper', platform: 'linux' as const }
      failOnce(operation)
      expect(() => materializeNodeCarrier(spec)).toThrow(`${operation} fault`)
      expect(readdirSync(binDir)).toEqual([])
      const carrier = materializeNodeCarrier(spec)
      expect(readFileSync(carrier, 'utf8')).toContain('exec "/helper" "$@"\n')
      expect(readdirSync(binDir)).toEqual(['node'])
    }
  )

  it.each(['partial-write', 'chmod', 'truncate', 'rename'])(
    '更新 %s 失败保留旧模板，允许重试',
    (operation) => {
      const binDir = join(workDir(), 'node-bin')
      const spec = { binDir, nodeCommand: '/previous/helper', platform: 'linux' as const }
      const carrier = materializeNodeCarrier(spec)
      const original = readFileSync(carrier, 'utf8')
      const identity = lstatSync(carrier)
      failOnce(operation)
      expect(() => materializeNodeCarrier({ ...spec, nodeCommand: '/new/helper' })).toThrow(
        `${operation} fault`
      )
      expect(readFileSync(carrier, 'utf8')).toBe(original)
      expect(lstatSync(carrier).ino).toBe(identity.ino)
      expect(readdirSync(binDir)).toEqual(['node'])
      materializeNodeCarrier({ ...spec, nodeCommand: '/new/helper' })
      expect(readFileSync(carrier, 'utf8')).toContain('exec "/new/helper" "$@"\n')
    }
  )

  it('超大 foreign 文件在读取前拒绝，内容和身份不变', () => {
    const binDir = join(workDir(), 'node-bin')
    mkdirSync(binDir)
    const file = join(binDir, 'node')
    writeFileSync(file, 'foreign')
    const fd = openSync(file, 'r+')
    try {
      actualFs.ftruncateSync(fd, 128 * 1024 * 1024)
      const before = lstatSync(file)
      vi.mocked(readFileSync).mockClear()
      vi.mocked(readSync).mockClear()
      expect(() =>
        materializeNodeCarrier({ binDir, nodeCommand: '/helper', platform: 'linux' })
      ).toThrow('too large')
      expect(readFileSync).not.toHaveBeenCalled()
      expect(readSync).not.toHaveBeenCalled()
      const after = lstatSync(file)
      expect(after.ino).toBe(before.ino)
      expect(after.size).toBe(before.size)
      expect(after.mtimeMs).toBe(before.mtimeMs)
      const marker = Buffer.alloc(7)
      actualFs.readSync(fd, marker, 0, marker.length, 0)
      expect(marker.toString()).toBe('foreign')
      expect(readdirSync(binDir)).toEqual(['node'])
    } finally {
      closeSync(fd)
    }
  })

  it('文件在 fstat 后增长也只做有界读取', () => {
    const binDir = join(workDir(), 'node-bin')
    mkdirSync(binDir)
    const file = join(binDir, 'node')
    writeFileSync(file, 'foreign')
    vi.mocked(readSync).mockImplementationOnce((fd, buffer) => {
      const writer = openSync(file, 'r+')
      try {
        actualFs.ftruncateSync(writer, 128 * 1024 * 1024)
      } finally {
        closeSync(writer)
      }
      return actualFs.readSync(fd, buffer, 0, buffer.byteLength, 0)
    })
    expect(() =>
      materializeNodeCarrier({ binDir, nodeCommand: '/helper', platform: 'linux' })
    ).toThrow('too large')
    expect(readSync).toHaveBeenCalledTimes(1)
    expect(vi.mocked(readSync).mock.calls[0]![1].byteLength).toBeLessThanOrEqual(64 * 1024 + 1)
    expect(readdirSync(binDir)).toEqual(['node'])
  })

  it('首次发布前出现的 foreign 目标不覆盖，也不清理', () => {
    const binDir = join(workDir(), 'node-bin')
    const file = join(binDir, 'node')
    vi.mocked(fchmodSync).mockImplementationOnce((fd, mode) => {
      actualFs.fchmodSync(fd, mode)
      writeFileSync(file, 'foreign')
    })
    expect(() =>
      materializeNodeCarrier({ binDir, nodeCommand: '/helper', platform: 'linux' })
    ).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('foreign')
    expect(readdirSync(binDir)).toEqual(['node'])
  })

  it('更新暂存期间被 foreign 替换的旧目标不覆盖', () => {
    const root = workDir()
    const binDir = join(root, 'node-bin')
    const spec = { binDir, nodeCommand: '/previous/helper', platform: 'linux' as const }
    const file = materializeNodeCarrier(spec)
    const foreign = join(root, 'foreign')
    writeFileSync(foreign, 'foreign')
    vi.mocked(fchmodSync).mockImplementationOnce((fd, mode) => {
      actualFs.fchmodSync(fd, mode)
      actualFs.renameSync(foreign, file)
    })
    expect(() => materializeNodeCarrier({ ...spec, nodeCommand: '/new/helper' })).toThrow('unowned')
    expect(readFileSync(file, 'utf8')).toBe('foreign')
    expect(readdirSync(binDir)).toEqual(['node'])
  })

  it('首次发布后临时 unlink 失败，按身份清理目标且能重试', () => {
    const binDir = join(workDir(), 'node-bin')
    const spec = { binDir, nodeCommand: '/helper', platform: 'linux' as const }
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      throw new Error('unlink fault')
    })
    expect(() => materializeNodeCarrier(spec)).toThrow('unlink fault')
    expect(readdirSync(binDir)).toEqual([])
    const carrier = materializeNodeCarrier(spec)
    expect(lstatSync(carrier).nlink).toBe(1)
  })

  it('失败清理不移除在首次发布后被 foreign 替换的目标', () => {
    const root = workDir()
    const binDir = join(root, 'node-bin')
    const file = join(binDir, 'node')
    const foreign = join(root, 'foreign')
    writeFileSync(foreign, 'foreign')
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      actualFs.renameSync(foreign, file)
      throw new Error('unlink fault')
    })
    expect(() =>
      materializeNodeCarrier({ binDir, nodeCommand: '/helper', platform: 'linux' })
    ).toThrow('unlink fault')
    expect(readFileSync(file, 'utf8')).toBe('foreign')
    expect(readdirSync(binDir)).toEqual(['node'])
  })

  it.each(['', '  ', '/helper\rnew', '/helper\nnew', '/helper\0new'])(
    '拒绝非法 command %j，且不创建目录',
    (nodeCommand) => {
      const binDir = join(workDir(), 'node-bin')
      expect(() => materializeNodeCarrier({ binDir, nodeCommand })).toThrow('Invalid node carrier')
      expect(existsSync(binDir)).toBe(false)
    }
  )

  it('拒绝 Windows 不合法的双引号路径', () => {
    const binDir = join(workDir(), 'node-bin')
    expect(() =>
      materializeNodeCarrier({ binDir, nodeCommand: 'C:\\bad" & marker', platform: 'win32' })
    ).toThrow('contains a quote')
    expect(existsSync(binDir)).toBe(false)
  })

  it('拒绝陌生文件及只伪造 ownership 前缀的内容，不覆盖', () => {
    const binDir = join(workDir(), 'node-bin')
    mkdirSync(binDir)
    const file = join(binDir, 'node')
    for (const content of [
      'user owned node\n',
      '#!/bin/sh\n# dsh-hub node carrier v1\nexport ELECTRON_RUN_AS_NODE=1\nexec "/helper"; marker "$@"\n'
    ]) {
      writeFileSync(file, content)
      expect(() =>
        materializeNodeCarrier({ binDir, nodeCommand: '/helper', platform: 'linux' })
      ).toThrow('unowned')
      expect(readFileSync(file, 'utf8')).toBe(content)
    }
  })

  it('拒绝 hardlink，即使内容为自有模板也不修改其他文件', () => {
    const root = workDir()
    const binDir = join(root, 'node-bin')
    const file = materializeNodeCarrier({ binDir, nodeCommand: '/helper', platform: 'linux' })
    const other = join(root, 'linked-file')
    linkSync(file, other)
    const before = readFileSync(other, 'utf8')
    expect(() =>
      materializeNodeCarrier({ binDir, nodeCommand: '/updated', platform: 'linux' })
    ).toThrow('Unsafe node carrier file')
    expect(readFileSync(other, 'utf8')).toBe(before)
  })

  it.skipIf(process.platform === 'win32')('拒绝 carrier 文件 symlink，包括断链', () => {
    const root = workDir()
    const binDir = join(root, 'node-bin')
    mkdirSync(binDir)
    const target = join(root, 'marker')
    writeFileSync(target, 'unchanged')
    symlinkSync(target, join(binDir, 'node'))
    expect(() => materializeNodeCarrier({ binDir, nodeCommand: '/helper' })).toThrow('Unsafe')
    expect(readFileSync(target, 'utf8')).toBe('unchanged')
    const brokenBin = join(root, 'broken-bin')
    mkdirSync(brokenBin)
    symlinkSync(join(root, 'absent'), join(brokenBin, 'node'))
    expect(() => materializeNodeCarrier({ binDir: brokenBin, nodeCommand: '/helper' })).toThrow(
      'Unsafe'
    )
    expect(existsSync(join(root, 'absent'))).toBe(false)
  })

  it('拒绝 binDir 和祖先目录的 symlink/junction', () => {
    const root = workDir()
    const target = join(root, 'target')
    mkdirSync(target)
    const alias = join(root, 'alias')
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    for (const binDir of [alias, join(alias, 'node-bin')]) {
      expect(() => materializeNodeCarrier({ binDir, nodeCommand: process.execPath })).toThrow(
        'Unsafe node carrier directory'
      )
    }
    expect(existsSync(join(target, 'node'))).toBe(false)
    expect(existsSync(join(target, 'node-bin'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    '实际无 shell 执行 carrier，透传参数并覆盖 Node 模式',
    () => {
      const root = workDir()
      const carrier = materializeNodeCarrier({
        binDir: join(root, 'node-bin'),
        nodeCommand: process.execPath
      })
      const marker = join(root, 'marker.cjs')
      writeFileSync(
        marker,
        'process.stdout.write(JSON.stringify({ mode: process.env.ELECTRON_RUN_AS_NODE, args: process.argv.slice(2) }))'
      )
      const args = ['one two', '"quoted"', '$literal', '`literal`', '\\slash', '']
      const output = execFileSync(carrier, [marker, ...args], {
        env: { ...process.env, PATH: '', ELECTRON_RUN_AS_NODE: '0' },
        encoding: 'utf8'
      })
      expect(JSON.parse(output)).toEqual({ mode: '1', args })
      // 模拟包生命周期中的裸 node；显式执行 /bin/sh，不开启 child_process 的 shell 选项。
      const lifecycle = execFileSync('/bin/sh', ['-c', 'node marker.cjs'], {
        cwd: root,
        env: { ...process.env, PATH: join(root, 'node-bin'), ELECTRON_RUN_AS_NODE: '0' },
        encoding: 'utf8'
      })
      expect(JSON.parse(lifecycle)).toEqual({ mode: '1', args: [] })
    }
  )

  it.skipIf(process.platform === 'win32')('特殊字符宿主文件名不会执行路径中的 shell 表达式', () => {
    const root = workDir()
    const nodeCommand = join(root, 'helper $(`touch injected`) `touch injected` " \\ & ; \'')
    writeFileSync(nodeCommand, '#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$@"\n', {
      mode: 0o700
    })
    const binDir = join(root, 'node-bin')
    const carrier = materializeNodeCarrier({ binDir, nodeCommand })
    expect(execFileSync(carrier, ['literal argument'], { cwd: root, encoding: 'utf8' })).toBe(
      '1\nliteral argument\n'
    )
    expect(existsSync(join(root, 'injected'))).toBe(false)
    // 复杂路径仍须被识别为自有模板，能随宿主路径更新。
    materializeNodeCarrier({ binDir, nodeCommand: process.execPath })
    expect(readFileSync(carrier, 'utf8')).not.toContain('touch injected')
  })
})
