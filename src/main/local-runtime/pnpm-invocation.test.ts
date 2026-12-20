import { EventEmitter } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { killProcessGroup } from '../transport/spawn'
import {
  COMMAND_TIMEOUT_MS,
  pnpmChildEnv,
  pnpmFetchInfo,
  resolvePnpmInvocation,
  spawnPnpm,
  tailLines,
  type CommandRunner
} from './pnpm-invocation'

vi.mock('../transport/spawn', () => ({ killProcessGroup: vi.fn() }))
const fixtureRoots: string[] = []

function workDir(): string {
  const base = resolve('hub-data')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(realpathSync(base), 'e2e-pnpm-invocation-'))
  fixtureRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    if (realpathSync(root) !== root) throw new Error(`Unsafe test cleanup: ${root}`)
    rmSync(root, { recursive: true, force: true })
  }
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function setPlatform(platform: NodeJS.Platform): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
}

function childFixture(): {
  child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; pid: undefined }
  spawnImpl: typeof spawn
} {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    pid: undefined
  })
  const spawnImpl = vi.fn(() => child) as unknown as typeof spawn
  return { child, spawnImpl }
}

describe('resolvePnpmInvocation', () => {
  it.each(['darwin', 'win32'] as const)(
    'bundled native pnpm executes directly without Node/npm: %s',
    async (platform) => {
      setPlatform(platform)
      vi.stubEnv('PATH', '')
      const pnpmExecutable = join(
        '/app',
        'resources',
        'pnpm',
        platform === 'win32' ? 'pnpm.exe' : 'pnpm'
      )
      const run = vi.fn()
      const result = await resolvePnpmInvocation(run, (path) => path === pnpmExecutable, {
        pnpmExecutable
      })
      expect(result).toEqual({
        command: pnpmExecutable,
        prefixArgs: [],
        env: undefined
      })
      expect(run).not.toHaveBeenCalled()
    }
  )

  it('preserves an explicit bundled environment without injecting Node mode', async () => {
    const result = await resolvePnpmInvocation(vi.fn(), () => true, {
      pnpmExecutable: '/app/pnpm',
      env: { PATH: '/real-node:/carrier', CUSTOM: 'yes' }
    })
    expect(result).toEqual({
      command: '/app/pnpm',
      prefixArgs: [],
      env: { PATH: '/real-node:/carrier', CUSTOM: 'yes' }
    })
  })

  it('fails closed if an explicitly bundled executable is missing', async () => {
    setPlatform('darwin')
    vi.stubEnv('PATH', '/custom/bin')
    const executable = join('/custom/bin', 'pnpm')
    const run = vi.fn()
    expect(
      await resolvePnpmInvocation(run, (path) => path === executable, {
        pnpmExecutable: '/missing/pnpm'
      })
    ).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('accepts a native binary header and rejects a POSIX JS launcher', async () => {
    const root = workDir()
    const executable = join(root, process.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
    copyFileSync(process.execPath, executable)
    expect(
      await resolvePnpmInvocation(vi.fn(), undefined, { pnpmExecutable: executable })
    ).toMatchObject({
      command: executable,
      prefixArgs: []
    })
    writeFileSync(executable, '#!/usr/bin/env node\nrequire("pnpm/bin/pnpm.cjs")\n')
    expect(
      await resolvePnpmInvocation(vi.fn(), undefined, { pnpmExecutable: executable })
    ).toBeNull()
  })

  it('requires which output to name an existing executable', async () => {
    setPlatform('darwin')
    vi.stubEnv('PATH', '')
    const run = vi.fn<CommandRunner>(async (command) => ({
      code: 0,
      stdout: command === 'which' ? '/unusual/pnpm\n' : '12.30.1\n',
      stderr: ''
    }))
    expect(await resolvePnpmInvocation(run, (path) => path === '/unusual/pnpm')).toEqual({
      command: '/unusual/pnpm',
      prefixArgs: []
    })
    expect(await resolvePnpmInvocation(run, () => false)).toBeNull()
  })

  it.each(['12.5.1', '12.26.0', '12.29.0', '13.0.0', 'v12.30.1', 'not-pnpm'])(
    'rejects an unbundled native candidate reporting %s',
    async (version) => {
      setPlatform('darwin')
      vi.stubEnv('PATH', '/custom/bin')
      const executable = join('/custom/bin', 'pnpm')
      const run = vi.fn(async () => ({ code: 0, stdout: `${version}\n`, stderr: '' }))
      expect(await resolvePnpmInvocation(run, (path) => path === executable)).toBeNull()
      expect(run).toHaveBeenCalledWith(
        executable,
        ['--version', '--pm-on-fail=ignore'],
        expect.objectContaining({
          env: expect.objectContaining({ pnpm_config_pm_on_fail: 'ignore' })
        })
      )
    }
  )

  it('accepts only an exact native fallback version and never uses a shell', async () => {
    setPlatform('win32')
    vi.stubEnv('PATH', 'C:/tools')
    vi.stubEnv('PNPM_CONFIG_PM_ON_FAIL', 'download')
    const executable = join('C:/tools', 'pnpm.exe')
    const run = vi.fn<CommandRunner>(async () => ({ code: 0, stdout: '12.30.1\n', stderr: '' }))
    expect(await resolvePnpmInvocation(run, (path) => path === executable)).toEqual({
      command: executable,
      prefixArgs: []
    })
    expect(run).toHaveBeenCalledExactlyOnceWith(
      executable,
      ['--version', '--pm-on-fail=ignore'],
      expect.objectContaining({
        env: expect.objectContaining({ pnpm_config_pm_on_fail: 'ignore' })
      })
    )
    expect(run.mock.calls[0]?.[2]?.env).not.toHaveProperty('PNPM_CONFIG_PM_ON_FAIL')
  })

  it('resolves a Windows pnpm.exe without using a shell', async () => {
    setPlatform('win32')
    vi.stubEnv('PATH', 'C:/tools')
    const executable = join('C:/tools', 'pnpm.exe')
    const run = vi.fn<CommandRunner>(async () => ({ code: 0, stdout: '12.30.1\n', stderr: '' }))
    expect(await resolvePnpmInvocation(run, (path) => path === executable)).toEqual({
      command: executable,
      prefixArgs: []
    })
    expect(run).toHaveBeenCalledExactlyOnceWith(
      executable,
      ['--version', '--pm-on-fail=ignore'],
      expect.objectContaining({ timeoutMs: 10_000 })
    )
  })

  it('does not fall back to Windows pnpm.cjs or .cmd/.bat launchers', async () => {
    setPlatform('win32')
    vi.stubEnv('PATH', 'C:/tools')
    const run = vi.fn()
    expect(await resolvePnpmInvocation(run, (path) => /\.(cmd|bat|cjs)$/.test(path))).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it.each(['C:/tools/pnpm.cmd', 'C:/tools/pnpm.BAT', 'C:\\Windows\\System32\\cmd.exe'])(
    'does not accept a bundled shell executable: %s',
    async (pnpmExecutable) => {
      setPlatform('win32')
      expect(
        await resolvePnpmInvocation(vi.fn(), () => true, {
          pnpmExecutable
        })
      ).toBeNull()
    }
  )
})

describe('pnpmChildEnv', () => {
  it('preserves Electron env and adds Node search dirs while pinning native pnpm version management', () => {
    vi.stubEnv('PATH', '/existing/bin')
    const env = pnpmChildEnv(
      {
        command: '/app/pnpm',
        prefixArgs: [],
        env: { ELECTRON_RUN_AS_NODE: '1' }
      },
      { EXTRA: 'yes', pnpm_config_pm_on_fail: 'download', PNPM_SHIM_BYPASS: '0' }
    )
    expect(env).toMatchObject({
      ELECTRON_RUN_AS_NODE: '1',
      EXTRA: 'yes',
      pnpm_config_pm_on_fail: 'ignore',
      PNPM_SHIM_BYPASS: '1'
    })
    expect(env.PATH).toContain('/app')
    expect(env.PATH).toContain('/existing/bin')
    expect(env.PATH).toContain('pnpm')
  })

  it('merges invocation PATH and keeps the real Node ahead of the carrier', () => {
    const realNode = join('/trusted', 'node-bin')
    const carrier = join('/private', 'carrier')
    const env = pnpmChildEnv(
      {
        command: '/app/pnpm',
        prefixArgs: [],
        env: {
          PATH: [realNode, carrier].join(delimiter)
        }
      },
      {}
    )
    const dirs = env.PATH!.split(delimiter)
    expect(dirs).toContain(realNode)
    expect(dirs).toContain(carrier)
    expect(dirs.indexOf(realNode)).toBeLessThan(dirs.indexOf(carrier))
  })
})

describe('spawnPnpm', () => {
  it('buffers stdout/stderr independently, handles split UTF-8 and flushes partial lines', async () => {
    const { child, spawnImpl } = childFixture()
    const lines: string[] = []
    const pending = spawnPnpm(
      { command: 'node', prefixArgs: ['pnpm.cjs'] },
      ['add'],
      {
        env: process.env,
        onLine: (line) => lines.push(line)
      },
      spawnImpl
    )
    child.stdout.emit('data', Buffer.from('out-'))
    child.stderr.emit('data', Buffer.from('err-'))
    child.stdout.emit('data', Buffer.from('line\r\n'))
    child.stderr.emit('data', Buffer.from('line\n'))
    const utf8 = Buffer.from('完成')
    child.stdout.emit('data', utf8.subarray(0, 1))
    child.stdout.emit('data', utf8.subarray(1))
    child.stderr.emit('data', Buffer.from('err-tail'))
    child.emit('close', 0, null)
    expect(await pending).toEqual({
      code: 0,
      stdout: 'out-line\r\n完成',
      stderr: 'err-line\nerr-tail'
    })
    expect(lines).toEqual(['out-line', 'err-line', '完成', 'err-tail'])
    expect(spawnImpl).toHaveBeenCalledWith(
      'node',
      ['pnpm.cjs', 'add'],
      expect.objectContaining({
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32'
      })
    )
  })

  it('executes a real Node child and collects both streams', async () => {
    const result = await spawnPnpm(
      {
        command: process.execPath,
        prefixArgs: ['-e', "process.stdout.write('OUT\\n'); process.stderr.write('ERR\\n')"]
      },
      [],
      { env: process.env }
    )
    expect(result).toEqual({ code: 0, stdout: 'OUT\n', stderr: 'ERR\n' })
  })

  it('rejects spawn errors and cleans timers', async () => {
    vi.useFakeTimers()
    const { child, spawnImpl } = childFixture()
    const pending = spawnPnpm(
      { command: 'node', prefixArgs: [] },
      [],
      { env: process.env },
      spawnImpl
    )
    child.emit('error', new Error('ENOENT'))
    await expect(pending).rejects.toThrow('ENOENT')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects signal termination rather than treating null exit code as success', async () => {
    const { child, spawnImpl } = childFixture()
    const pending = spawnPnpm(
      { command: 'node', prefixArgs: [] },
      [],
      { env: process.env },
      spawnImpl
    )
    child.emit('close', null, 'SIGTERM')
    await expect(pending).rejects.toThrow(/被信号终止.*SIGTERM/)
  })

  it('returns nonzero exit codes for the caller to diagnose', async () => {
    const { child, spawnImpl } = childFixture()
    const pending = spawnPnpm(
      { command: 'node', prefixArgs: [] },
      [],
      { env: process.env },
      spawnImpl
    )
    child.emit('close', 7, null)
    expect((await pending).code).toBe(7)
  })

  it('kills the process group on timeout, escalates, and rejects even a zero close', async () => {
    vi.useFakeTimers()
    const { child, spawnImpl } = childFixture()
    const pending = spawnPnpm(
      { command: 'node', prefixArgs: [] },
      [],
      { env: process.env },
      spawnImpl
    )
    await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS)
    expect(killProcessGroup).toHaveBeenCalledWith(child, 'SIGTERM')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(killProcessGroup).toHaveBeenCalledWith(child, 'SIGKILL')
    child.emit('close', 0, null)
    await expect(pending).rejects.toThrow(/pnpm 执行超时/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('kills the process group on abort and clears the deadline on close', async () => {
    vi.useFakeTimers()
    const { child, spawnImpl } = childFixture()
    const controller = new AbortController()
    const pending = spawnPnpm(
      { command: 'node', prefixArgs: [] },
      [],
      {
        env: process.env,
        signal: controller.signal
      },
      spawnImpl
    )
    controller.abort()
    expect(killProcessGroup).toHaveBeenCalledWith(child, 'SIGTERM')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(killProcessGroup).toHaveBeenCalledWith(child, 'SIGKILL')
    child.emit('close', null, 'SIGTERM')
    await expect(pending).rejects.toThrow(/已取消/)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not spawn an already-cancelled invocation', async () => {
    const { spawnImpl } = childFixture()
    const controller = new AbortController()
    controller.abort()
    await expect(
      spawnPnpm(
        { command: 'node', prefixArgs: [] },
        [],
        {
          env: process.env,
          signal: controller.signal
        },
        spawnImpl
      )
    ).rejects.toThrow(/已取消/)
    expect(spawnImpl).not.toHaveBeenCalled()
  })

  it.each(['pnpm.cmd', 'pnpm.BAT', 'C:\\Windows\\System32\\cmd.exe'])(
    'rejects Windows shells without dispatching spawn: %s',
    async (command) => {
      setPlatform('win32')
      const { spawnImpl } = childFixture()
      await expect(
        spawnPnpm(
          { command, prefixArgs: [] },
          [],
          {
            env: process.env
          },
          spawnImpl
        )
      ).rejects.toThrow(/不允许/)
      expect(spawnImpl).not.toHaveBeenCalled()
    }
  )
})

describe('pnpmFetchInfo', () => {
  it.each(['fetched', 'found_in_store'])(
    'counts a ready package exactly by its identity: %s',
    (status) => {
      expect(
        pnpmFetchInfo(JSON.stringify({ name: 'pnpm:progress', status, packageId: 'is-odd@3.0.1' }))
      ).toEqual({ path: 'is-odd@3.0.1', kind: 'tarball' })
    }
  )

  it.each([
    '',
    'not JSON',
    'null',
    '[]',
    '42',
    '{"name":"pnpm:progress","status":"resolved","packageId":"x@1"}',
    '{"name":"pnpm:progress","status":"fetching","packageId":"x@1"}',
    '{"name":"pnpm:fetching-progress","status":"fetched","packageId":"x@1"}',
    '{"name":"pnpm:package-manifest","status":"fetched","packageId":"x@1"}',
    '{"name":"pnpm:progress","status":"fetched","percent":100}',
    '{"name":"pnpm:progress","status":"fetched","packageId":12}',
    '{"name":"pnpm:progress","status":"fetched","packageId":"  "}',
    'Progress: resolved 10, reused 10, downloaded 0',
    'npm http fetch GET 200 https://registry.npmjs.org/a/-/a.tgz 1ms'
  ])('rejects metadata, partial progress, or malformed output: %s', (line) => {
    expect(pnpmFetchInfo(line)).toBeNull()
  })
})

describe('tailLines', () => {
  it('returns only the final diagnostic lines', () => {
    expect(tailLines(' first\nsecond\nlast\n', 2)).toBe('second\nlast')
  })
})
