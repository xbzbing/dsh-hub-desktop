import { describe, expect, it, vi } from 'vitest'
import {
  createSystemDshInstaller,
  npmGlobalEntry,
  npmGlobalPrefixFor,
  resolveSystemNpm,
  systemDshReasonKey,
  type NpmInvocation
} from './system-dsh-install'

const npm: NpmInvocation = {
  command: '/usr/local/bin/node',
  prefixArgs: ['/usr/local/lib/node_modules/npm/bin/npm-cli.js']
}

function installer(overrides: Partial<Parameters<typeof createSystemDshInstaller>[0]> = {}) {
  return createSystemDshInstaller({
    platform: 'linux',
    cwd: '/home/user',
    env: {},
    resolveNpm: async () => npm,
    ...overrides
  })
}

describe('npm 全局布局判定', () => {
  it('只认 npm 全局布局：POSIX 必须在 lib 下，pnpm 虚拟存储与本地依赖不猜', () => {
    expect(
      npmGlobalPrefixFor('/Users/x/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', 'linux')
    ).toBe('/Users/x/.local')
    expect(
      npmGlobalPrefixFor('/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', 'linux')
    ).toBe('/usr/local')
    expect(
      npmGlobalPrefixFor(
        'C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
        'win32'
      )
    ).toBe('C:/Users/x/AppData/Roaming/npm')
    expect(
      npmGlobalPrefixFor(
        '/Users/x/Library/pnpm/global/5/node_modules/.pnpm/@deepseek-ai+dsh@0.1.6/node_modules/@deepseek-ai/dsh/lib/bin.js',
        'linux'
      )
    ).toBeNull()
    expect(
      npmGlobalPrefixFor('/Users/x/proj/node_modules/@deepseek-ai/dsh/lib/bin.js', 'linux')
    ).toBeNull()
    expect(npmGlobalPrefixFor('/opt/homebrew/bin/dsh', 'linux')).toBeNull()
    expect(npmGlobalPrefixFor('/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', 'linux')).toBeNull()
  })

  it('入口路径与布局判定互逆（POSIX 多一层 lib，Windows 在根下）', () => {
    const prefix = '/Users/x/.local'
    expect(npmGlobalEntry(prefix, 'linux')).toBe(
      '/Users/x/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js'
    )
    expect(npmGlobalPrefixFor(npmGlobalEntry(prefix, 'linux'), 'linux')).toBe(prefix)
    expect(npmGlobalEntry('C:\\npm', 'win32')).toContain('node_modules')
  })
})

describe('系统 npm 解析', () => {
  it('POSIX：npm 是 npm-cli.js 的符号链接，配 PATH 上的 node 直跑脚本', async () => {
    const platform = 'linux' as const
    const bin = '/home/x/.nvm/versions/node/v22/bin'
    const cli = '/home/x/.nvm/versions/node/v22/lib/node_modules/npm/bin/npm-cli.js'
    const files = new Set([`${bin}/npm`, `${bin}/node`, cli])
    const invocation = await resolveSystemNpm({
      path: bin,
      platform,
      exists: (path) => files.has(path),
      realpath: async (path) => (path === `${bin}/npm` ? cli : path)
    })
    expect(invocation).toEqual({ command: `${bin}/node`, prefixArgs: [cli] })
  })

  it('PATH 缺少 node 时退回应用内置 node 模式', async () => {
    const platform = 'linux' as const
    const bin = '/usr/local/bin'
    const cli = '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
    const files = new Set([`${bin}/npm`, cli])
    const invocation = await resolveSystemNpm({
      path: bin,
      platform,
      exists: (path) => files.has(path),
      realpath: async () => cli
    })
    expect(invocation?.prefixArgs).toEqual([cli])
    expect(invocation?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
  })

  it('Windows：只认 npm.cmd，npm-cli.js 在 prefix 的 node_modules 下', async () => {
    const platform = 'win32' as const
    const bin = 'C:\\Users\\x\\AppData\\Roaming\\npm'
    const files = new Set([
      `${bin}\\npm.cmd`,
      `${bin}\\node_modules\\npm\\bin\\npm-cli.js`,
      'C:\\nodejs\\node.exe'
    ])
    const invocation = await resolveSystemNpm({
      path: `${bin};C:\\nodejs`,
      platform,
      exists: (path) => files.has(path),
      realpath: async (path) => path
    })
    expect(invocation).toEqual({
      command: 'C:\\nodejs\\node.exe',
      prefixArgs: [`${bin}\\node_modules\\npm\\bin\\npm-cli.js`]
    })
  })

  it('首个存在的 npm 给不出 npm-cli.js 时继续尝试后面的候选', async () => {
    // Windows 常见形态：PATH 里残留已删版本管理器的 npm.cmd，旁边的 node_modules/npm 已不存在。
    const platform = 'win32' as const
    const stale = 'C:\\stale'
    const good = 'C:\\nodejs'
    const files = new Set([
      `${stale}\\npm.cmd`,
      `${good}\\npm.cmd`,
      `${good}\\node_modules\\npm\\bin\\npm-cli.js`,
      `${good}\\node.exe`
    ])
    const invocation = await resolveSystemNpm({
      path: `${stale};${good}`,
      platform,
      exists: (path) => files.has(path),
      realpath: async (path) => path
    })
    expect(invocation).toEqual({
      command: `${good}\\node.exe`,
      prefixArgs: [`${good}\\node_modules\\npm\\bin\\npm-cli.js`]
    })
  })

  it('node 取这份 npm 自带的那个，不用 PATH 里更早的旧 node', async () => {
    const platform = 'linux' as const
    const global = '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
    const files = new Set([
      '/usr/local/bin/npm',
      '/usr/local/bin/node',
      global,
      // PATH 更靠前的旧 node（例如另一个版本管理器）不应被选中。
      '/opt/old/bin/node'
    ])
    const invocation = await resolveSystemNpm({
      path: '/opt/old/bin:/usr/local/bin',
      platform,
      exists: (path) => files.has(path),
      realpath: async (path) => (path === '/usr/local/bin/npm' ? global : path)
    })
    expect(invocation).toEqual({ command: '/usr/local/bin/node', prefixArgs: [global] })
  })

  it('找不到 npm 时返回 null，不猜位置', async () => {
    expect(
      await resolveSystemNpm({
        path: '/nowhere',
        platform: 'linux',
        exists: () => false,
        realpath: async (path) => path
      })
    ).toBeNull()
  })
})

describe('系统 dsh 探测', () => {
  it('npm 全局安装 → 给出 prefix 与 npm 入口', async () => {
    const install = await installer({
      realpath: async () => '/Users/x/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js'
    }).detect('/Users/x/.local/bin/dsh')
    expect(install).toEqual({ mode: 'npm-global', prefix: '/Users/x/.local', npm })
  })

  it('符号链接解析失败或非 npm 布局 → 不可代管', async () => {
    expect(
      await installer({ realpath: async () => Promise.reject(new Error('ENOENT')) }).detect(
        '/opt/homebrew/bin/dsh'
      )
    ).toEqual({ mode: 'unmanaged' })
    expect(
      await installer({ realpath: async () => '/opt/homebrew/Cellar/dsh/0.2.3/bin/dsh' }).detect(
        '/opt/homebrew/bin/dsh'
      )
    ).toEqual({ mode: 'unmanaged' })
  })

  it('布局是 npm 全局安装但找不到可用 npm → 可区分的原因，不冒充「不是 npm 全局安装」', async () => {
    const install = await installer({
      realpath: async () => '/Users/x/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      resolveNpm: async () => null
    }).detect('/Users/x/.local/bin/dsh')
    expect(install).toEqual({ mode: 'npm-global-no-npm', prefix: '/Users/x/.local' })
    // 非 npm 布局仍归「不可代管」，两者不能混为一谈。
    expect(
      await installer({
        realpath: async () => '/opt/homebrew/Cellar/dsh/0.2.3/bin/dsh',
        resolveNpm: async () => null
      }).detect('/opt/homebrew/bin/dsh')
    ).toEqual({ mode: 'unmanaged' })
  })

  it('原因文案按模式区分：缺 npm 指向修 npm，其它指向原安装器', () => {
    expect(systemDshReasonKey('npm-global-no-npm')).toBe('detail.version.reason.globalNpmMissing')
    expect(systemDshReasonKey('unmanaged')).toBe('detail.version.reason.globalUnmanaged')
    expect(systemDshReasonKey(undefined)).toBe('detail.version.reason.globalUnmanaged')
    expect(systemDshReasonKey('npm-global')).toBe('detail.version.reason.globalUnmanaged')
  })
})

describe('npm 全局原位升级', () => {
  const npmGlobal = {
    mode: 'npm-global' as const,
    prefix: '/Users/x/.local',
    npm
  }

  it('用 --prefix 固定安装目录并按需带 registry，成功后核对入口', async () => {
    const calls: { command: string; args: string[]; options?: unknown }[] = []
    const run = vi.fn(async (command: string, args: string[], options?: unknown) => {
      calls.push({ command, args, options })
      return { code: 0, stdout: '', stderr: '' }
    })
    const progress = vi.fn()
    await installer({
      run,
      registry: () => 'https://registry.example.com',
      exists: () => true
    }).install({ install: npmGlobal, version: '0.2.3', onProgress: progress })

    expect(run).toHaveBeenCalledTimes(1)
    const [call] = calls
    expect(call?.command).toBe(npm.command)
    expect(call?.args).toEqual([
      ...npm.prefixArgs,
      'install',
      '-g',
      '--prefix',
      '/Users/x/.local',
      '--no-audit',
      '--no-fund',
      '--loglevel',
      'http',
      '--registry=https://registry.example.com',
      '@deepseek-ai/dsh@0.2.3'
    ])
    expect(call?.options).toMatchObject({ cwd: '/home/user', env: {} })
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('@deepseek-ai/dsh@0.2.3'))
  })

  it('npm 失败时透出脱敏后的末尾输出', async () => {
    const run = vi.fn(async () => ({
      code: 1,
      stdout: '',
      stderr: 'npm error code EACCES\nnpm error https://user:secret@example.com/x.tgz'
    }))
    await expect(
      installer({ run, exists: () => true }).install({ install: npmGlobal, version: '0.2.3' })
    ).rejects.toThrow(/EACCES/)
    await expect(
      installer({ run, exists: () => true }).install({ install: npmGlobal, version: '0.2.3' })
    ).rejects.not.toThrow(/secret/)
  })

  it('安装子进程沿用探测 npm 时用的 PATH（lifecycle 脚本能解析到同一 node）', async () => {
    const bin = '/home/x/.nvm/versions/node/v22/bin'
    const cli = '/home/x/.nvm/versions/node/v22/lib/node_modules/npm/bin/npm-cli.js'
    const entry = '/home/x/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js'
    const files = new Set([`${bin}/npm`, `${bin}/node`, cli, entry])
    const calls: { options?: { env?: NodeJS.ProcessEnv } }[] = []
    const run = vi.fn(async (_command: string, _args: string[], options?: unknown) => {
      calls.push({ options: options as { env?: NodeJS.ProcessEnv } })
      return { code: 0, stdout: '', stderr: '' }
    })
    const instance = createSystemDshInstaller({
      platform: 'linux',
      cwd: '/home/user',
      // Hub 继承的最小 PATH 里没有 node，真正的目录只出现在探测用的 PATH 里。
      env: { PATH: '/usr/bin:/bin' },
      path: async () => bin,
      exists: (candidate) => files.has(candidate),
      realpath: async (candidate) =>
        candidate === `${bin}/npm`
          ? cli
          : candidate === '/home/x/.local/bin/dsh'
            ? entry
            : candidate,
      run
    })
    const install = await instance.detect('/home/x/.local/bin/dsh')
    expect(install.mode).toBe('npm-global')
    if (install.mode !== 'npm-global') throw new Error('unreachable')
    await instance.install({ install, version: '0.2.3' })
    expect(calls[0]?.options?.env?.PATH).toBe(bin)
  })

  it('安装成功但入口不存在 → 明确报错，不当作成功', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
    await expect(
      installer({ run, exists: () => false }).install({ install: npmGlobal, version: '0.2.3' })
    ).rejects.toThrow(/未找到 dsh 入口/)
  })

  it('并发请求串行写同一个 prefix：前一次结束前不开始下一次', async () => {
    const starts: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const run = vi.fn(async (command: string, args: string[]) => {
      const spec = args.at(-1) ?? ''
      starts.push(`start:${command}:${spec}`)
      await gate
      starts.push(`end:${command}:${spec}`)
      return { code: 0, stdout: '', stderr: '' }
    })
    const instance = installer({ run, exists: () => true })
    const first = instance.install({ install: npmGlobal, version: '0.2.3' })
    const second = instance.install({ install: npmGlobal, version: '0.2.4' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(run).toHaveBeenCalledTimes(1)
    release()
    await Promise.all([first, second])
    const prefix = `${npm.command}:@deepseek-ai/dsh@`
    expect(starts).toEqual([
      `start:${prefix}0.2.3`,
      `end:${prefix}0.2.3`,
      `start:${prefix}0.2.4`,
      `end:${prefix}0.2.4`
    ])
  })
})
