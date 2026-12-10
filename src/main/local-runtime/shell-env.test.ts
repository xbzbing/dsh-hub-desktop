import { describe, expect, it, vi } from 'vitest'
import type { CommandResult, CommandRunner } from './exec-file'
import {
  PROTECTED_KEYS,
  createShellEnvResolver,
  mergeShellEnv,
  resolveBaseEnv,
  resolveShellEnv
} from './shell-env'

function runReturning(result: CommandResult | (() => Promise<CommandResult>)): CommandRunner {
  return vi.fn(typeof result === 'function' ? result : async () => result)
}

/** 拼 `env -0` 风格输出：KEY=VALUE\0KEY=VALUE\0... */
function nullDelimited(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${k}=${v}`).join('\0') + '\0'
}

describe('resolveShellEnv（登录 shell 全量环境解析）', () => {
  it('zsh：用 -l -i -c env -0 解析出完整环境', async () => {
    const run = runReturning({
      code: 0,
      stdout: nullDelimited([
        ['PATH', '/custom/bin:/usr/bin'],
        ['HTTP_PROXY', 'http://127.0.0.1:7890'],
        ['FOO', 'bar']
      ]),
      stderr: ''
    })
    const env = await resolveShellEnv({ run, platform: 'darwin', shell: '/bin/zsh' })
    expect(env?.get('HTTP_PROXY')).toBe('http://127.0.0.1:7890')
    expect(env?.get('FOO')).toBe('bar')
    expect(run).toHaveBeenCalledWith('/bin/zsh', ['-l', '-i', '-c', 'env -0'])
  })

  it('值里含 = 与换行：\\0 分隔不被截断', async () => {
    const run = runReturning({
      code: 0,
      stdout: nullDelimited([
        ['A', 'key=with=equals'],
        ['B', 'line1\nline2']
      ]),
      stderr: ''
    })
    const env = await resolveShellEnv({ run, platform: 'linux', shell: '/bin/bash' })
    expect(env?.get('A')).toBe('key=with=equals')
    expect(env?.get('B')).toBe('line1\nline2')
  })

  it('非 zsh/bash（fish）→ null，不执行任何命令', async () => {
    const run = runReturning({ code: 0, stdout: '', stderr: '' })
    expect(await resolveShellEnv({ run, platform: 'darwin', shell: '/usr/bin/fish' })).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('win32 → null，不执行任何命令', async () => {
    const run = runReturning({ code: 0, stdout: '', stderr: '' })
    expect(await resolveShellEnv({ run, platform: 'win32', shell: '/bin/zsh' })).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('非 0 退出 / 空输出 → null', async () => {
    const failed = runReturning({ code: 1, stdout: '', stderr: 'boom' })
    expect(await resolveShellEnv({ run: failed, platform: 'darwin', shell: '/bin/zsh' })).toBeNull()
    const empty = runReturning({ code: 0, stdout: '', stderr: '' })
    expect(await resolveShellEnv({ run: empty, platform: 'darwin', shell: '/bin/zsh' })).toBeNull()
  })

  it('执行器 reject（超时/ENOENT）→ null，不抛异常', async () => {
    const run = runReturning(() => Promise.reject(new Error('timeout')))
    expect(await resolveShellEnv({ run, platform: 'darwin', shell: '/bin/zsh' })).toBeNull()
  })
})

describe('mergeShellEnv（合并登录 shell 环境）', () => {
  const base: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', EXISTING: 'base' }

  it('shell 值覆盖或新增，PATH 走 mergeLoginPath 前置去重', () => {
    const shellEnv = new Map<string, string>([
      ['PATH', '/custom/bin:/usr/bin'],
      ['EXISTING', 'shell'],
      ['NEW', 'value']
    ])
    const merged = mergeShellEnv(base, shellEnv, 'darwin')
    expect(merged.NEW).toBe('value')
    expect(merged.EXISTING).toBe('shell')
    // 登录目录前置、与 base 去重保序
    expect(merged.PATH).toBe('/custom/bin:/usr/bin:/bin')
  })

  it('受保护键不被 shell 环境覆盖', () => {
    const withProtected = { ...base, DSH_HOME: '/hub/home' }
    const shellEnv = new Map<string, string>(
      [...PROTECTED_KEYS].map((k) => [k, 'from-shell'] as [string, string])
    )
    const merged = mergeShellEnv(withProtected, shellEnv, 'darwin')
    expect(merged.DSH_HOME).toBe('/hub/home')
    for (const key of PROTECTED_KEYS) {
      expect(merged[key]).not.toBe('from-shell')
    }
  })

  it('shellEnv 为 null → 原样返回 base 副本', () => {
    const merged = mergeShellEnv(base, null, 'darwin')
    expect(merged).toEqual(base)
    expect(merged).not.toBe(base)
  })
})

describe('resolveBaseEnv（子进程基础环境，与实例启动同源）', () => {
  const base: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }

  it('完整 shell 环境可用时用它，登录 PATH 不再解析', async () => {
    const loginPath = vi.fn(async () => '/login/bin')
    const env = await resolveBaseEnv({
      base,
      inherit: true,
      shellEnv: async () => new Map([['PATH', '/nvm/node/bin:/usr/bin']]),
      loginPath,
      platform: 'darwin'
    })
    // 只有 .zshrc 装配的目录（nvm 等）也能解析到；与 base 去重保序
    expect(env.PATH).toBe('/nvm/node/bin:/usr/bin:/bin')
    expect(loginPath).not.toHaveBeenCalled()
  })

  it('关闭继承时只用登录 PATH', async () => {
    const shellEnv = vi.fn(async () => new Map([['PATH', '/nvm/node/bin']]))
    const env = await resolveBaseEnv({
      base,
      inherit: false,
      shellEnv,
      loginPath: async () => '/opt/homebrew/bin:/usr/bin',
      platform: 'darwin'
    })
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
    expect(shellEnv).not.toHaveBeenCalled()
  })

  it('完整 shell 环境解析失败 → 回退登录 PATH；有 shell 环境但无 PATH → 保持 base', async () => {
    const rejected = await resolveBaseEnv({
      base,
      inherit: true,
      shellEnv: () => Promise.reject(new Error('boom')),
      loginPath: async () => '/login/bin',
      platform: 'darwin'
    })
    expect(rejected.PATH).toBe('/login/bin:/usr/bin:/bin')
    // 与实例启动同一口径：shell 环境解析成功即视为权威，不再叠加登录 PATH。
    const noPath = await resolveBaseEnv({
      base,
      inherit: true,
      shellEnv: async () => new Map([['FOO', 'bar']]),
      loginPath: async () => '/login/bin',
      platform: 'darwin'
    })
    expect(noPath.PATH).toBe('/usr/bin:/bin')
    expect(noPath.FOO).toBe('bar')
  })

  it('每次调用都向调用方取一次 shell 环境（缓存由调用方持有），刷新缓存后即生效', async () => {
    const shellEnv = vi.fn(async () => new Map([['PATH', '/nvm/node/bin']]))
    const options = {
      base,
      inherit: true,
      shellEnv,
      loginPath: async () => null,
      platform: 'darwin' as const
    }
    await resolveBaseEnv(options)
    await resolveBaseEnv(options)
    expect(shellEnv).toHaveBeenCalledTimes(2)
  })

  it('基础 PATH 为空串时不产出前导分隔符', async () => {
    const env = await resolveBaseEnv({
      base: { PATH: '' },
      inherit: false,
      shellEnv: async () => null,
      loginPath: async () => '/login/bin',
      platform: 'darwin'
    })
    expect(env.PATH).toBe('/login/bin')
  })

  it('两侧都不可用（Windows 无 shell 环境且注册表读取失败）→ 保持基础 PATH', async () => {
    const env = await resolveBaseEnv({
      base: { PATH: 'C:\\Windows\\system32;C:\\Windows' },
      inherit: true,
      shellEnv: async () => null,
      loginPath: async () => null,
      platform: 'win32'
    })
    expect(env.PATH).toBe('C:\\Windows\\system32;C:\\Windows')
  })
})

describe('createShellEnvResolver（进程内缓存）', () => {
  it('多次调用只解析一次', async () => {
    const probe = vi.fn(async () => new Map([['A', '1']]))
    const resolve = createShellEnvResolver(probe)
    await resolve()
    await resolve()
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('解析 reject 缓存为 null，不再重试', async () => {
    const probe = vi.fn(() => Promise.reject(new Error('boom')))
    const resolve = createShellEnvResolver(probe)
    expect(await resolve()).toBeNull()
    expect(await resolve()).toBeNull()
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('invalidate 后下次调用重新解析', async () => {
    const probe = vi.fn(async () => new Map([['A', '1']]))
    const resolve = createShellEnvResolver(probe)
    await resolve()
    await resolve()
    expect(probe).toHaveBeenCalledTimes(1)
    resolve.invalidate()
    await resolve()
    expect(probe).toHaveBeenCalledTimes(2)
  })
})
