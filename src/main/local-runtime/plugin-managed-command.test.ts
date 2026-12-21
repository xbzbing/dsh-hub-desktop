import { describe, expect, it, vi } from 'vitest'
import { existsSync, realpathSync } from 'node:fs'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LocalInstance } from '@shared/contracts'
import { createPluginCommandRunner, type PluginCommandDeps } from './plugin-command'
import type { CommandRunner } from './exec-file'
import { isManagedProfileQuarantined, waitManagedProfileSettled } from './plugin-managed-command'
import { configurePluginMessages } from './plugin-messages'
import { assertNativePnpmProfile } from './pnpm-profile-compatibility'

const INSTANCE = { id: 'inst-1', transport: 'local' } as LocalInstance
const RESOLVED = { entry: '/target/dsh/bin.js', version: '0.2.3' }
const PACKAGE_RESULT = {
  exitCode: 0,
  output: 'installed',
  truncated: false,
  logPath: '/profile/log'
}

function fakeManaged(
  reply: Record<string, unknown> = { kind: 'result', result: PACKAGE_RESULT, cancelled: false }
) {
  return vi.fn<CommandRunner>(async (_command, args) => {
    const request = JSON.parse(args[args.indexOf('--') + 1]!) as { marker: string }
    return {
      code: 0,
      stdout: `random notice\n${request.marker}${JSON.stringify(reply.kind === 'error' ? { settled: true, ...reply } : reply)}\n`,
      stderr: ''
    }
  })
}

function build(overrides: Partial<PluginCommandDeps> = {}) {
  const runManaged = fakeManaged()
  const run = vi.fn<CommandRunner>().mockRejectedValue(new Error('CLI must not run'))
  const runner = createPluginCommandRunner({
    run,
    runManaged,
    homeAndProfile: () => ({ home: '/owned/home', profile: 'web' }),
    resolveNode: () => '/target/node',
    nodeInvocation: {
      command: '/electron/node',
      args: ['--no-warnings'],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    },
    pnpmBinDir: '/bundled/pnpm',
    inheritShellEnv: () => false,
    shellEnv: async () => null,
    loginPath: async () => '/login/bin',
    ...overrides
  })
  return { runner, run, runManaged }
}

async function withTarget(
  source: string,
  runTest: (
    runner: ReturnType<typeof createPluginCommandRunner>,
    resolved: { entry: string; version: string },
    root: string
  ) => Promise<void>,
  overrides: Partial<PluginCommandDeps> = {}
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'hub-managed-'))
  try {
    const packageDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-plugin-manager')
    await mkdir(packageDir, { recursive: true })
    await writeFile(
      join(packageDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-plugin-manager',
        type: 'module',
        exports: { './operations': './operations.js' }
      })
    )
    await writeFile(join(packageDir, 'operations.js'), source)
    const entry = join(root, 'bin.js')
    await writeFile(entry, "throw new Error('CLI entry must never execute')")
    const { runner } = build({
      runManaged: undefined,
      resolveNode: () => process.execPath,
      nodeInvocation: { command: process.execPath, args: [], env: {} },
      homeAndProfile: () => ({ home: join(root, 'home'), profile: 'web' }),
      ...overrides
    })
    await runTest(runner, { entry, version: '0.2.3' }, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('托管插件命令', () => {
  it('real legacy metadata stays byte-identical and no quarantine marker or package process is created', async () => {
    const runManaged = vi.fn<CommandRunner>(async () => {
      throw new Error('package process must not start')
    })
    await withTarget(
      '',
      async (runner, resolved, root) => {
        const dir = join(root, 'home', 'profiles', 'web')
        const modules = join(dir, 'node_modules')
        await mkdir(modules, { recursive: true })
        const metadata = join(modules, '.modules.yaml')
        const manifest = join(dir, 'package.json')
        const source =
          'packageManager: pnpm@10.30.0\nlayoutVersion: 5\nstoreDir: /legacy/store/v10\nnodeLinker: isolated\n'
        const packageJson = '{"dependencies":{"demo":"1.0.0"},"bundles":["demo"]}\n'
        await writeFile(metadata, source)
        await writeFile(manifest, packageJson)
        const before = await stat(metadata)
        await expect(
          runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], resolved)
        ).rejects.toMatchObject({ code: 'invalid-state' })
        expect(await readFile(metadata, 'utf8')).toBe(source)
        expect(await readFile(manifest, 'utf8')).toBe(packageJson)
        const after = await stat(metadata)
        expect({ ino: after.ino, size: after.size, mtimeMs: after.mtimeMs }).toEqual({
          ino: before.ino,
          size: before.size,
          mtimeMs: before.mtimeMs
        })
        await expect(access(join(dir, '.dsh-hub-plugin-quarantine.json'))).rejects.toMatchObject({
          code: 'ENOENT'
        })
        expect(runManaged).not.toHaveBeenCalled()
        expect(isManagedProfileQuarantined(dir)).toBe(false)
      },
      { runManaged, assertPnpmProfile: (dir) => assertNativePnpmProfile(dir) }
    )
  })

  it.each(['add', 'install', 'update', 'remove', 'rebuild'])(
    'rejects legacy profile %s before preparation, marker or dispatch',
    async (command) => {
      const error = new Error('legacy profile must be migrated manually')
      const assertPnpmProfile = vi.fn(async () => {
        throw error
      })
      const prepareProfile = vi.fn(async () => undefined)
      const { runner, run, runManaged } = build({ assertPnpmProfile, prepareProfile })
      await expect(
        runner.runManagedPlugin(INSTANCE, [command, 'demo'], RESOLVED)
      ).rejects.toMatchObject({ cause: error })
      expect(assertPnpmProfile).toHaveBeenCalledWith(
        join('/owned/home', 'profiles', 'web'),
        RESOLVED.entry
      )
      expect(prepareProfile).not.toHaveBeenCalled()
      expect(runManaged).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
    }
  )

  it('managed probe and script-free store preparation do not inspect the profile layout', async () => {
    const assertPnpmProfile = vi.fn(async () => {
      throw new Error('legacy profile')
    })
    const probe = build({
      assertPnpmProfile,
      runManaged: fakeManaged({ kind: 'probe', supported: true })
    })
    await expect(probe.runner.supportsManagedProbe(INSTANCE, RESOLVED)).resolves.toBe(true)
    const { runner, runManaged } = build({ assertPnpmProfile })
    await runner.runManagedPlugin(INSTANCE, ['store', 'add', 'demo'], RESOLVED, 'npmjs', {
      ignoreScripts: true
    })
    expect(assertPnpmProfile).not.toHaveBeenCalled()
    expect(runManaged).toHaveBeenCalledOnce()
  })

  it('rereads layout after preparation and never wraps rejection as an unknown package result', async () => {
    const error = new Error('profile changed during preparation')
    const assertPnpmProfile = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(error)
    const { runner, runManaged } = build({ assertPnpmProfile })
    await expect(
      runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], RESOLVED)
    ).rejects.toMatchObject({ cause: error })
    expect(assertPnpmProfile).toHaveBeenCalledTimes(2)
    expect(runManaged).not.toHaveBeenCalled()
  })

  it('缓存命令兼容 pnpm 10 的配置型禁脚本参数，并强制 scoped 来源', async () => {
    const { runner, runManaged } = build()
    await runner.runManagedPlugin(
      INSTANCE,
      ['store', 'add', '@scope/plugin@1.2.0', '--ignore-scripts'],
      RESOLVED,
      'npmjs',
      { ignoreScripts: true }
    )
    const args = runManaged.mock.calls[0]![1]
    expect(args).toContain('--config.ignore-scripts=true')
    expect(args).not.toContain('--ignore-scripts')
    expect(args).toContain('--config.@scope:registry=https://registry.npmjs.org')
    expect(runManaged.mock.calls[0]![2]?.env?.['npm_config_@scope:registry']).toBe(
      'https://registry.npmjs.org'
    )
    expect(runManaged.mock.calls[0]![2]?.env?.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true')
  })

  it('remove 不使用 pnpm 10 不接受的 registry 专用参数', async () => {
    const { runner, runManaged } = build()
    await runner.runManagedPlugin(INSTANCE, ['remove', 'plugin'], RESOLVED, 'npmmirror')
    const args = runManaged.mock.calls[0]![1]
    expect(args).toContain('--config.registry=https://registry.npmmirror.com')
    expect(args).not.toContain('--registry=https://registry.npmmirror.com')
  })
  it('error回执未声明settled时不能当作可安全失败或取消成功', async () => {
    const { runner } = build({
      runManaged: fakeManaged({
        kind: 'error',
        settled: false,
        reason: 'managed-cancelled',
        message: 'not confirmed'
      })
    })
    await expect(
      runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED)
    ).rejects.toMatchObject({ reason: 'managed-protocol' })
  })

  it('取消发生在启动前时不创建命令；Electron兜底保留运行环境', async () => {
    const controller = new AbortController()
    controller.abort()
    const { runner, runManaged } = build({ resolveNode: () => null })
    await expect(
      runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED, null, {
        signal: controller.signal
      })
    ).rejects.toMatchObject({ reason: 'managed-cancelled' })
    expect(runManaged).not.toHaveBeenCalled()
    await runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED)
    expect(runManaged.mock.calls[0]![0]).toBe('/electron/node')
    expect(runManaged.mock.calls[0]![2]?.env?.ELECTRON_RUN_AS_NODE).toBe('1')
  })

  it('成功回执中的自由文本仍脱敏，结果JSON保持有效', async () => {
    const { runner } = build({
      runManaged: fakeManaged({
        kind: 'result',
        cancelled: false,
        result: {
          ...PACKAGE_RESULT,
          output: 'npmToken=private-token https://registry.test/pkg?token=secret-url'
        }
      })
    })
    const result = await runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED)
    expect(JSON.parse(result.stdout).output).toContain('npmToken=***')
    expect(result.stdout).not.toContain('private-token')
    expect(result.stdout).not.toContain('secret-url')
  })

  it('使用目标node和anchor，固定脚本与JSON参数分离，不激活新bundle并保留expected', async () => {
    const { runner, run, runManaged } = build()
    const expected = { name: 'demo', version: '1.2.3' }
    const result = await runner.runManagedPlugin(
      INSTANCE,
      ['add', 'demo@1.2.3', '--save-exact'],
      RESOLVED,
      'npmjs',
      { expected }
    )
    const [command, args, options] = runManaged.mock.calls[0]!
    expect(command).toBe('/target/node')
    expect(args.slice(args.indexOf('/target/dsh/bin.js'))).toEqual([
      '/target/dsh/bin.js',
      'plugin',
      '--profile',
      'web',
      'add',
      'demo@1.2.3',
      '--save-exact',
      '--registry=https://registry.npmjs.org'
    ])
    expect(args).toContain('--registry=https://registry.npmjs.org')
    const script = args[args.indexOf('--eval') + 1]!
    expect(script).toContain('realpathSync.native(entry)')
    expect(script).toContain('createRequire(realEntry)')
    expect(script).toContain("execution: 'service', activateNewBundles: false")
    expect(script).not.toContain('demo@1.2.3')
    const request = JSON.parse(args[args.indexOf('--') + 1]!)
    expect(request).toMatchObject({
      expected,
      profile: 'web',
      // 实现按平台拼路径：Windows 上分隔符是反斜杠，目标 dsh 也是同平台进程。
      dir: join('/owned/home', 'profiles', 'web'),
      outputBytes: 16384
    })
    expect(options?.env).toMatchObject({ DSH_HOME: '/owned/home', PNPM_SHIM_BYPASS: '1' })
    expect(options?.env?.PATH).toContain('/bundled/pnpm')
    expect(JSON.parse(result.stdout)).toEqual(PACKAGE_RESULT)
    expect(run).not.toHaveBeenCalled()
  })

  it('准备时全环境禁止脚本，含官方repair路径；真实安装不自动授权build', async () => {
    const { runner, runManaged } = build()
    await runner.runManagedPlugin(INSTANCE, ['add', 'demo@1.2.3'], RESOLVED, null, {
      ignoreScripts: true
    })
    const [, args, options] = runManaged.mock.calls[0]!
    expect(args).toContain('--ignore-scripts')
    expect(options?.env?.npm_config_ignore_scripts).toBe('true')
    expect(options?.env?.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true')
    await runner.runManagedPlugin(INSTANCE, ['add', 'demo@1.2.3'], RESOLVED, null, {
      ignoreScripts: false
    })
    const [, realArgs] = runManaged.mock.calls[1]!
    expect(realArgs).not.toContain('--ignore-scripts')
    expect(realArgs).not.toContain('--allow-build')
    expect(realArgs).not.toContain('--dangerously-allow-all-builds')
  })

  it('能力探测不预检profile，也不调用CLI fallback', async () => {
    const prepareProfile = vi.fn(async () => undefined)
    const runManaged = fakeManaged({ kind: 'probe', supported: true })
    const { runner, run } = build({ runManaged, prepareProfile })
    expect(await runner.supportsManagedProbe(INSTANCE, RESOLVED)).toBe(true)
    expect(prepareProfile).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    const args = runManaged.mock.calls[0]![1]
    expect(JSON.parse(args[args.indexOf('--') + 1]!)).toMatchObject({ probe: true })
  })

  it('旧DSH能力缺失明确拒绝，探测返回false而非静默热卸载', async () => {
    const runManaged = fakeManaged({
      kind: 'error',
      reason: 'managed-unavailable',
      message: 'require newer dsh operations: export missing'
    })
    const { runner, run } = build({ runManaged })
    await expect(
      runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], RESOLVED)
    ).rejects.toMatchObject({
      code: 'invalid-state',
      reason: 'managed-unavailable',
      message: expect.stringContaining('require newer dsh operations')
    })
    expect(await runner.supportsManagedProbe(INSTANCE, RESOLVED)).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('非零操作结果透出脱敏诊断，缺完成marker是未知结果', async () => {
    const runManaged = fakeManaged({
      kind: 'result',
      cancelled: false,
      result: {
        ...PACKAGE_RESULT,
        exitCode: 1,
        output:
          'ERR_PNPM_PEER_DEP_ISSUES npmToken=sensitive-token https://registry.test/pkg?token=url-secret'
      }
    })
    const { runner } = build({ runManaged })
    await expect(
      runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED)
    ).rejects.toMatchObject({
      reason: 'managed-failed',
      message: expect.stringContaining('ERR_PNPM_PEER_DEP_ISSUES')
    })
    try {
      await runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED)
    } catch (error) {
      expect((error as Error).message).not.toContain('sensitive-token')
      expect((error as Error).message).not.toContain('url-secret')
    }
    const noReceipt = build({
      runManaged: async () => ({ code: 0, stdout: 'no completion', stderr: '' })
    })
    await expect(
      noReceipt.runner.runManagedPlugin(INSTANCE, ['add', 'demo'], RESOLVED)
    ).rejects.toMatchObject({ reason: 'managed-protocol' })
  })
})

describe('真实Node与隔离operations模块', () => {
  it('重启时只有损坏的持久marker也阻止操作，不能按控制器PID或坏JSON自动清除', async () => {
    await withTarget('export const oldOperations = true', async (_runner, resolved, root) => {
      const profileDir = join(root, 'home', 'profiles', 'web')
      await mkdir(profileDir, { recursive: true })
      const path = join(profileDir, '.dsh-hub-plugin-quarantine.json')
      await writeFile(path, '{unconfirmed', { mode: 0o600 })
      const prepareProfile = vi.fn(async () => undefined)
      const { runner, runManaged } = build({
        homeAndProfile: () => ({ home: join(root, 'home'), profile: 'web' }),
        prepareProfile
      })
      expect(isManagedProfileQuarantined(profileDir)).toBe(true)
      let released = false
      void waitManagedProfileSettled(profileDir).then(() => {
        released = true
      })
      await expect(
        runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], resolved)
      ).rejects.toMatchObject({ reason: 'managed-protocol' })
      expect(prepareProfile).not.toHaveBeenCalled()
      expect(runManaged).not.toHaveBeenCalled()
      expect(await readFile(path, 'utf8')).toBe('{unconfirmed')
      expect(released).toBe(false)
    })
  })

  it.each(['SIGKILL', 'operations throw'] as const)(
    '%s 后独立child仍写，隔离及资源租约保持且跨模块重建读取持久marker',
    async (failureMode) => {
      await withTarget(
        [
          "import { spawn } from 'node:child_process'",
          "import { writeFile } from 'node:fs/promises'",
          "import { dirname, join } from 'node:path'",
          'export async function runPluginCommand(context) {',
          '  const root = dirname(context.installAnchor)',
          "  const writer = spawn(process.execPath, ['-e', \"const fs = require('node:fs'); setInterval(() => fs.appendFileSync(process.argv[1], 'x'), 20)\", join(root, 'ticks')], { detached: true, stdio: 'ignore' })",
          '  writer.unref()',
          "  await writeFile(join(root, 'pids'), JSON.stringify({ controller: process.pid, child: writer.pid }))",
          failureMode === 'SIGKILL'
            ? '  await new Promise(() => {})'
            : "  throw new Error('recordRun failed after spawning package writer')",
          '}'
        ].join('\n'),
        async (runner, resolved, root) => {
          const profileDir = join(root, 'home', 'profiles', 'web')
          let childPid: number | undefined
          let controllerPid: number | undefined
          let leaseReleased = false
          const outcome = runner.runManagedPlugin(INSTANCE, ['add', 'demo'], resolved).then(
            () => null,
            (error: unknown) => error
          )
          try {
            await vi.waitFor(() => access(join(root, 'pids')), { timeout: 15_000, interval: 20 })
            // fixture 用 writeFile 落 pids，读取可能先看到空文件；重试到内容完整为止。
            const pidsRef: { value: { controller: number; child: number } | null } = { value: null }
            await vi.waitFor(
              async () => {
                try {
                  pidsRef.value = JSON.parse(await readFile(join(root, 'pids'), 'utf8'))
                } catch {
                  throw new Error('fixture pids file is incomplete')
                }
              },
              { timeout: 15_000, interval: 20 }
            )
            if (pidsRef.value === null) throw new Error('fixture pids file was never readable')
            controllerPid = pidsRef.value.controller
            childPid = pidsRef.value.child
            await vi.waitFor(() => access(join(root, 'ticks')), { timeout: 15_000, interval: 20 })
            void waitManagedProfileSettled(profileDir).then(() => {
              leaseReleased = true
            })
            const before = (await stat(join(root, 'ticks'))).size
            if (failureMode === 'SIGKILL') process.kill(controllerPid!, 'SIGKILL')
            expect(await outcome).toMatchObject({ reason: 'managed-protocol' })
            await vi.waitFor(
              async () => expect((await stat(join(root, 'ticks'))).size).toBeGreaterThan(before),
              { timeout: 15_000, interval: 20 }
            )
            expect(isManagedProfileQuarantined(profileDir)).toBe(true)
            expect(leaseReleased).toBe(false)
            const marker = join(profileDir, '.dsh-hub-plugin-quarantine.json')
            // marker 由持有 fd 的操作原地改写，读取可能与一次写入/截断交错。
            let record: unknown = null
            await vi.waitFor(
              async () => {
                try {
                  record = JSON.parse(await readFile(marker, 'utf8'))
                } catch {
                  throw new Error('quarantine marker is still being rewritten')
                }
              },
              { timeout: 15_000, interval: 25 }
            )
            expect(record).toMatchObject({
              schemaVersion: 1,
              // Windows 终止进程没有信号语义（signal 恒为 null），两种死法都只能记为
              // 「没有可信回执」；POSIX 上强杀能区分出 controller-signal-exit。
              reason:
                failureMode === 'SIGKILL' && process.platform !== 'win32'
                  ? 'controller-signal-exit'
                  : 'completion-missing-or-invalid',
              controllerPid,
              nonce: expect.any(String)
            })
            expect(JSON.stringify(record)).not.toContain('demo')
            if (process.platform !== 'win32') expect((await stat(marker)).mode & 0o777).toBe(0o600)
            vi.resetModules()
            const restarted = await import('./plugin-managed-command')
            let restartedReleased = false
            void restarted.waitManagedProfileSettled(profileDir).then(() => {
              restartedReleased = true
            })
            expect(restarted.isManagedProfileQuarantined(profileDir)).toBe(true)
            await Promise.resolve()
            expect(restartedReleased).toBe(false)
            await expect(
              runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], resolved)
            ).rejects.toMatchObject({ reason: 'managed-protocol' })
          } finally {
            if (controllerPid !== undefined) {
              try {
                process.kill(controllerPid, 'SIGKILL')
              } catch {
                /* 控制器可能已经退出。 */
              }
            }
            if (childPid !== undefined) {
              try {
                process.kill(childPid, 'SIGKILL')
              } catch {
                /* fixture 子进程可能已经退出。 */
              }
              await vi.waitFor(() => expect(() => process.kill(childPid!, 0)).toThrow(), {
                timeout: 2000,
                interval: 20
              })
            }
          }
          expect(leaseReleased).toBe(false)
        }
      )
    }
  )

  it('正常exit但结果回包不完整不能settle或清marker', async () => {
    await withTarget(
      'export async function runPluginCommand() { return { exitCode: 0 } }',
      async (runner, resolved, root) => {
        const profileDir = join(root, 'home', 'profiles', 'web')
        await expect(
          runner.runManagedPlugin(INSTANCE, ['add', 'demo'], resolved)
        ).rejects.toMatchObject({ reason: 'managed-protocol' })
        let released = false
        void waitManagedProfileSettled(profileDir).then(() => {
          released = true
        })
        await Promise.resolve()
        expect(released).toBe(false)
        expect(isManagedProfileQuarantined(profileDir)).toBe(true)
        expect(
          JSON.parse(await readFile(join(profileDir, '.dsh-hub-plugin-quarantine.json'), 'utf8'))
            .reason
        ).toBe('completion-missing-or-invalid')
      }
    )
  })

  it('取消宽限超期报告未知并隔离profile，close后才解除并完成settled', async () => {
    await withTarget(
      [
        "import { mkdir } from 'node:fs/promises'",
        'export async function runPluginCommand(context, args, options) {',
        '  await mkdir(context.dir, { recursive: true })',
        '  await new Promise(resolve => setTimeout(resolve, 8000))',
        "  return { exitCode: 1, output: 'finished after cancellation', truncated: false, logPath: context.dir + '/log' }",
        '}'
      ].join('\n'),
      async (runner, resolved, root) => {
        await mkdir(join(root, 'real-home'))
        await symlink(
          join(root, 'real-home'),
          join(root, 'home'),
          process.platform === 'win32' ? 'junction' : 'dir'
        )
        const profileDir = join(root, 'home', 'profiles', 'web')
        const operation = runner.runManagedPlugin(INSTANCE, ['add', 'demo'], resolved, null, {
          timeoutMs: 100
        })
        await expect(operation).rejects.toMatchObject({
          reason: 'managed-protocol',
          message: expect.stringContaining('待确认')
        })
        expect(isManagedProfileQuarantined(profileDir)).toBe(true)
        expect(isManagedProfileQuarantined(join(root, 'real-home', 'profiles', 'web'))).toBe(true)
        await expect(
          runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], resolved)
        ).rejects.toMatchObject({ reason: 'managed-protocol' })
        await waitManagedProfileSettled(profileDir)
        expect(isManagedProfileQuarantined(profileDir)).toBe(false)
        expect(await runner.supportsManagedProbe(INSTANCE, resolved)).toBe(true)
      }
    )
  }, 30_000)

  it('实际固定脚本可以运行，解析目标安装模块，命令参数不作为JavaScript执行', async () => {
    await withTarget(
      [
        'export async function runPluginCommand(context, args, options) {',
        "  console.log('unrelated module notice')",
        '  return { exitCode: 0, truncated: false, logPath: context.dir + "/log", output: JSON.stringify({ context, args, execution: options.execution, activateNewBundles: options.activateNewBundles, expected: options.expected, ignores: [options.env.npm_config_ignore_scripts, options.env.NPM_CONFIG_IGNORE_SCRIPTS] }) }',
        '}'
      ].join('\n'),
      async (runner, resolved, root) => {
        const dangerousLooking = "demo@1.2.3'; process.exit(89); //"
        const result = await runner.runManagedPlugin(
          INSTANCE,
          ['add', dangerousLooking, '--save-exact'],
          resolved,
          'npmjs',
          { expected: { name: 'demo', version: '1.2.3' }, ignoreScripts: true }
        )
        const output = JSON.parse(JSON.parse(result.stdout).output)
        expect(output.context).toMatchObject({
          profile: 'web',
          dir: join(root, 'home', 'profiles', 'web'),
          installAnchor: realpathSync.native(resolved.entry),
          cwd: process.cwd()
        })
        expect(output.args).toEqual([
          'add',
          dangerousLooking,
          '--save-exact',
          '--registry=https://registry.npmjs.org/',
          '--ignore-scripts'
        ])
        expect(output).toMatchObject({
          execution: 'service',
          activateNewBundles: false,
          expected: { name: 'demo', version: '1.2.3' }
        })
        // 两个大小写变体都要下发；Windows 的进程环境大小写不敏感，spawn 后只剩一个键。
        const ignores = (output.ignores as Array<string | null>).filter((value) => value !== null)
        expect(ignores).toHaveLength(process.platform === 'win32' ? 1 : 2)
        expect(ignores.every((value) => value === 'true')).toBe(true)
      }
    )
  })

  it('真实探测只有import，缺导出明确返回false，profile没有被创建', async () => {
    await withTarget('export const oldOperations = true', async (runner, resolved, root) => {
      expect(await runner.supportsManagedProbe(INSTANCE, resolved)).toBe(false)
      await expect(access(join(root, 'home'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(
        runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], resolved)
      ).rejects.toMatchObject({ reason: 'managed-unavailable' })
    })
  })

  it('入口不可达按托管执行失败回报，不误报为缺少官方operations', async () => {
    await withTarget(
      'export async function runPluginCommand() { return { exitCode: 0, output: "ok", truncated: false, logPath: "/log" } }',
      async (runner, resolved, root) => {
        const missing = { ...resolved, entry: join(root, 'removed', 'bin.js') }
        await expect(runner.supportsManagedProbe(INSTANCE, missing)).rejects.toMatchObject({
          code: 'invalid-state',
          reason: 'managed-failed',
          message: expect.stringMatching(/托管插件操作失败：[\s\S]*ENOENT/)
        })
        await expect(
          runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], missing)
        ).rejects.toMatchObject({
          reason: 'managed-failed',
          message: expect.not.stringContaining('require newer dsh operations')
        })
        configurePluginMessages(() => 'en')
        try {
          await expect(runner.supportsManagedProbe(INSTANCE, missing)).rejects.toMatchObject({
            message: expect.stringMatching(/The managed plugin operation failed: [\s\S]*ENOENT/)
          })
        } finally {
          configurePluginMessages(() => 'zh')
        }
      }
    )
  })

  it('operations已解析但模块加载失败按托管执行失败回报，不误报为缺少官方operations', async () => {
    await withTarget(
      "throw new Error('operations module load failed')",
      async (runner, resolved) => {
        await expect(runner.supportsManagedProbe(INSTANCE, resolved)).rejects.toMatchObject({
          reason: 'managed-failed',
          message: expect.stringContaining('operations module load failed')
        })
        await expect(
          runner.runManagedPlugin(INSTANCE, ['remove', 'demo'], resolved)
        ).rejects.toMatchObject({ reason: 'managed-failed' })
      }
    )
  })

  it('大小写不敏感文件系统上不同大小写的入口仍解析官方operations并返回真实安装锚点', async ({
    skip
  }) => {
    await withTarget(
      'export async function runPluginCommand(context) { return { exitCode: 0, output: JSON.stringify(context), truncated: false, logPath: context.dir + "/log" } }',
      async (runner, resolved) => {
        const wrongEntry = resolved.entry.replace('hub-managed-', 'HUB-MANAGED-')
        if (!existsSync(wrongEntry)) skip('需要大小写不敏感的文件系统')
        if (realpathSync(wrongEntry) === realpathSync.native(wrongEntry))
          skip('当前平台的 JS realpath 不保留入口大小写差异')
        const entry = { ...resolved, entry: wrongEntry }
        expect(await runner.supportsManagedProbe(INSTANCE, entry)).toBe(true)
        const result = await runner.runManagedPlugin(INSTANCE, ['add', 'demo'], entry)
        const output = JSON.parse(JSON.parse(result.stdout).output) as { installAnchor: string }
        expect(output.installAnchor).toBe(realpathSync.native(wrongEntry))
        expect(output.installAnchor).not.toBe(realpathSync(wrongEntry))
      }
    )
  })

  it('pnpm隔离布局经符号链接入口也可探测并解析官方operations与安装锚点', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hub-managed-pnpm-'))
    try {
      const storeScope = join(
        root,
        'runtime',
        'node_modules',
        '.pnpm',
        '@deepseek-ai+dsh@0.3.0-rc.4',
        'node_modules',
        '@deepseek-ai'
      )
      const dshDir = join(storeScope, 'dsh')
      await mkdir(join(dshDir, 'lib'), { recursive: true })
      await writeFile(
        join(dshDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh',
          version: '0.3.0-rc.4',
          type: 'module',
          exports: { './package.json': './package.json', './lib/*': './lib/*' }
        })
      )
      await writeFile(
        join(dshDir, 'lib', 'bin.js'),
        "throw new Error('CLI entry must never execute')"
      )

      const managerDir = join(
        root,
        'runtime',
        'node_modules',
        '.pnpm',
        '@deepseek-ai+dsh-plugin-manager@0.3.0-rc.4',
        'node_modules',
        '@deepseek-ai',
        'dsh-plugin-manager'
      )
      await mkdir(managerDir, { recursive: true })
      await writeFile(
        join(managerDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh-plugin-manager',
          type: 'module',
          exports: { './operations': './operations.js' }
        })
      )
      await writeFile(
        join(managerDir, 'operations.js'),
        [
          "import { createRequire } from 'node:module'",
          'export async function runPluginCommand(context, args) {',
          "  const resolved = createRequire(context.installAnchor).resolve('@deepseek-ai/dsh-web-app/package.json')",
          '  return { exitCode: 0, output: JSON.stringify({ args, installAnchor: context.installAnchor, resolved }), truncated: false, logPath: context.dir + "/log" }',
          '}'
        ].join('\n')
      )

      const webAppDir = join(
        root,
        'runtime',
        'node_modules',
        '.pnpm',
        '@deepseek-ai+dsh-web-app@0.3.0-rc.4',
        'node_modules',
        '@deepseek-ai',
        'dsh-web-app'
      )
      await mkdir(webAppDir, { recursive: true })
      await writeFile(
        join(webAppDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh-web-app',
          version: '0.3.0-rc.4',
          exports: { './package.json': './package.json' }
        })
      )

      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      await symlink(managerDir, join(storeScope, 'dsh-plugin-manager'), linkType)
      await symlink(webAppDir, join(storeScope, 'dsh-web-app'), linkType)
      const publicScope = join(root, 'runtime', 'node_modules', '@deepseek-ai')
      await mkdir(publicScope, { recursive: true })
      await symlink(dshDir, join(publicScope, 'dsh'), linkType)
      const entry = join(publicScope, 'dsh', 'lib', 'bin.js')

      const { runner } = build({
        runManaged: undefined,
        resolveNode: () => process.execPath,
        nodeInvocation: { command: process.execPath, args: [], env: {} },
        homeAndProfile: () => ({ home: join(root, 'home'), profile: 'web' })
      })
      const resolved = { entry, version: '0.3.0-rc.4' }
      expect(await runner.supportsManagedProbe(INSTANCE, resolved)).toBe(true)
      const result = await runner.runManagedPlugin(INSTANCE, ['add', 'demo@1.0.0'], resolved)
      const output = JSON.parse(JSON.parse(result.stdout).output)
      expect(output.args).toEqual(['add', 'demo@1.0.0'])
      expect(output.installAnchor).toBe(realpathSync.native(entry))
      expect(await realpath(output.resolved)).toBe(await realpath(join(webAppDir, 'package.json')))
      expect(output.resolved).toContain('.pnpm')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([0, 200])(
    '受控stdin取消等待官方操作和其子进程结束后才报告取消（PID写入延迟%sms）',
    async (pidWriteDelayMs) => {
      await withTarget(
        [
          "import { spawn } from 'node:child_process'",
          "import { once } from 'node:events'",
          "import { writeFile } from 'node:fs/promises'",
          "import { dirname, join } from 'node:path'",
          'export async function runPluginCommand(context, args, options) {',
          '  const root = dirname(context.installAnchor)',
          "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
          "  const exited = once(child, 'exit')",
          "  options.signal.addEventListener('abort', () => child.kill(), { once: true })",
          '  if (options.signal.aborted) child.kill()',
          ...(pidWriteDelayMs === 0
            ? []
            : [
                "  await writeFile(join(root, 'child-pid'), '')",
                `  await new Promise(resolve => setTimeout(resolve, ${pidWriteDelayMs}))`
              ]),
          "  await writeFile(join(root, 'child-pid'), String(child.pid) + '\\n')",
          '  let safetyExpired = false',
          '  const safety = setTimeout(() => { safetyExpired = true; child.kill() }, 3000)',
          '  await exited',
          '  clearTimeout(safety)',
          "  if (safetyExpired) throw new Error('Child cancellation watchdog expired')",
          "  await writeFile(join(root, 'settled'), 'finished')",
          "  return { exitCode: 1, output: 'cancelled', truncated: false, logPath: root + '/log' }",
          '}'
        ].join('\n'),
        async (runner, resolved, root) => {
          const controller = new AbortController()
          const completion = runner.runManagedPlugin(INSTANCE, ['add', 'demo'], resolved, null, {
            signal: controller.signal
          })
          const outcome = completion.then(
            () => null,
            (error: unknown) => error
          )
          const pid = await vi.waitFor(
            async () => {
              // 文件已创建不代表 writeFile 已写入内容；空文本会被 Number 转成 PID 0。
              const text = await readFile(join(root, 'child-pid'), 'utf8')
              expect(text).toMatch(/^[1-9]\d*\n$/)
              const value = Number(text)
              expect(Number.isSafeInteger(value)).toBe(true)
              return value
            },
            { timeout: 15_000, interval: 20 }
          )
          expect(() => process.kill(pid, 0)).not.toThrow()
          controller.abort()
          expect(await outcome).toMatchObject({ reason: 'managed-cancelled' })
          expect(await readFile(join(root, 'settled'), 'utf8')).toBe('finished')
          expect(() => process.kill(pid, 0)).toThrow()
        }
      )
    }
  )
})
