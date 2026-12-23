import { link, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandResult, CommandRunner, PnpmInvocation } from './runtime-installer'
import {
  createRuntimeInstaller as runtimeInstallerFactory,
  isPrivateVirtualStoreDir,
  readInstallingMarker,
  runtimeDirFor,
  runtimeEntryFor,
  runCommand,
  type InstalledRuntime
} from './runtime-installer'

let dirs: string[] = []
const buildRoots = new Map<string, string>()
const tmpDir = (): string => {
  const dir = join(process.cwd(), 'hub-data', 'test-tmp', `rt-${randomUUID().slice(0, 8)}`)
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  dirs = []
  buildRoots.clear()
})

describe('安装记录里的虚拟库位置', () => {
  const dir = join(process.cwd(), 'hub-data', 'e2e-virtual-store', 'runtimes', 'dsh-1.0.0')

  it.each(['.pnpm', 'node_modules/.pnpm', 'node_modules\\.pnpm', `${dir}/node_modules/.pnpm`])(
    '接受指向私有默认位置的写法 %s',
    (recorded) => {
      expect(isPrivateVirtualStoreDir(recorded, dir)).toBe(true)
    }
  )

  it('在 Windows 写法下忽略分隔符与大小写，但仍要求同一位置', () => {
    const windowsDir = 'D:\\a\\repo\\hub-data\\e2e-runtime\\runtimes\\dsh-1.0.0'
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      expect(isPrivateVirtualStoreDir('.pnpm', windowsDir)).toBe(true)
      expect(
        isPrivateVirtualStoreDir(
          'd:/A/repo/hub-data/e2e-runtime/runtimes/dsh-1.0.0/node_modules/.pnpm',
          windowsDir
        )
      ).toBe(true)
      expect(isPrivateVirtualStoreDir('D:\\a\\repo\\node_modules\\.pnpm', windowsDir)).toBe(false)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it.each([
    '/tmp/other/node_modules/.pnpm',
    'node_modules/.pnpm-evil',
    '.pnpm/../.pnpm',
    'node_modules',
    '',
    42
  ])('拒绝私有位置以外的记录 %j', (recorded) => {
    expect(isPrivateVirtualStoreDir(recorded, dir)).toBe(false)
  })
})

function okRun(stdout: string): CommandResult {
  return { code: 0, stdout, stderr: '' }
}

function fixtureRegistries(
  base: string,
  scoped: Record<string, string> = {}
): Record<string, { scopes?: string[]; prefix?: string }> {
  const routes: Record<string, { scopes?: string[]; prefix?: string }> = {
    'https://npm.pkg.github.com/': { prefix: 'gh' },
    'https://registry.npmjs.org/': { prefix: 'npmjs' },
    'https://npm.jsr.io/': { scopes: ['@jsr'] }
  }
  const baseUrl = new URL(base).href
  routes[baseUrl] = { ...routes[baseUrl], scopes: ['@', ...(routes[baseUrl]?.scopes ?? [])] }
  for (const [scope, url] of Object.entries(scoped)) {
    const key = new URL(url).href
    routes[key] = { ...routes[key], scopes: [...(routes[key]?.scopes ?? []), scope] }
  }
  return routes
}

async function fakeBuildArtifact(
  dir: string,
  identity: string,
  folder?: string,
  manifest: Record<string, unknown> = {}
): Promise<string> {
  const split = identity.lastIndexOf('@'),
    name = identity.slice(0, split),
    version = identity.slice(split + 1)
  const root = join(
    dir,
    'node_modules',
    '.pnpm',
    folder ?? `${name.replace('/', '+')}@${version}`,
    'node_modules',
    name
  )
  await mkdir(root, { recursive: true })
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name,
      version,
      scripts: { install: 'node fixture.cjs', postinstall: 'node fixture.cjs' },
      ...manifest
    })
  )
  buildRoots.set(identity, root)
  return root
}

async function fakeApprovalProof(dir: string, registry: string): Promise<void> {
  const policy = JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'))
  const identities = Object.keys(policy.allowBuilds).sort()
  const pairs = Object.entries(fixtureRegistries(registry))
    .map(
      ([url, route]) =>
        [
          url,
          {
            ...(route.scopes ? { scopes: [...route.scopes].sort() } : {}),
            ...(route.prefix ? { prefix: route.prefix } : {})
          }
        ] as const
    )
    .sort(([a], [b]) => a.localeCompare(b))
  const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
  await writeFile(
    join(dir, 'build-approval.json'),
    JSON.stringify(
      {
        schema: 1,
        root: dir,
        registryHash: digest(JSON.stringify(pairs)),
        workspaceHash: digest(
          JSON.stringify({
            packages: ['.'],
            allowBuilds: Object.fromEntries(identities.map((id) => [id, true]))
          })
        ),
        identities
      },
      null,
      2
    )
  )
}

/** 造一个「已安装」的运行时目录,让入口存在性校验通过 */
async function fakeInstallArtifacts(runtimesDir: string, version: string): Promise<string> {
  const entry = runtimeEntryFor(runtimesDir, version)
  await mkdir(
    join(runtimeDirFor(runtimesDir, version), 'node_modules', '@deepseek-ai', 'dsh', 'lib'),
    {
      recursive: true
    }
  )
  await writeFile(entry, '#!/usr/bin/env node\n', 'utf8')
  await writeFile(
    join(dirname(dirname(entry)), 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version }),
    'utf8'
  )
  for (const id of ['esbuild@1.0.0', '@scope/builder@1.0.0'])
    await fakeBuildArtifact(runtimeDirFor(runtimesDir, version), id)
  return entry
}

async function fakeNativePendingState(
  runtimesDir: string,
  cacheDir: string,
  version: string,
  pending = ['esbuild@1.0.0'],
  folders: Record<string, string> = {},
  packageManager = 'pnpm@12.30.1'
): Promise<void> {
  const dir = runtimeDirFor(runtimesDir, version)
  await fakeInstallArtifacts(runtimesDir, version)
  await mkdir(join(cacheDir, 'store', 'v11'), { recursive: true })
  await mkdir(join(dir, 'node_modules', '.pnpm'), { recursive: true })
  for (const identity of pending) await fakeBuildArtifact(dir, identity, folders[identity])
  await writeFile(
    join(dir, 'pnpm-lock.yaml'),
    `lockfileVersion: '9.0'\npackages:\n${[`@deepseek-ai/dsh@${version}`, ...pending].map((identity) => `  '${identity}':\n    resolution: {integrity: fixture}\n`).join('')}snapshots:\n`
  )
  await writeFile(
    join(dir, 'node_modules', '.modules.yaml'),
    `${JSON.stringify({ packageManager, layoutVersion: 5, nodeLinker: 'isolated', virtualStoreDir: '.pnpm', storeDir: join(cacheDir, 'store', 'v11'), pendingBuilds: [], ignoredBuilds: pending, allowBuilds: {} }, null, 2)}\n`
  )
}

function createRuntimeInstaller(
  options: Parameters<typeof runtimeInstallerFactory>[0]
): ReturnType<typeof runtimeInstallerFactory> {
  const run: CommandRunner = (command, args, execution) => {
    if (
      args[0] === 'config' &&
      args[1] === 'get' &&
      args[2] === 'registries' &&
      !(Object.hasOwn(options, 'registry') && options.registry === undefined && options.run)
    ) {
      const base =
        args
          .find((arg) => arg.startsWith('--config.registry='))
          ?.slice('--config.registry='.length) ?? 'https://registry.example/'
      return Promise.resolve(okRun(JSON.stringify(fixtureRegistries(base))))
    }
    return (options.run ?? runCommand)(command, args, execution)
  }
  return runtimeInstallerFactory({
    registry: 'https://registry.example/',
    resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] }),
    ...options,
    run
  })
}

describe('createRuntimeInstaller', () => {
  it('listAvailableVersions 解析 pnpm view 输出(剔除非字符串/含斜杠项)', async () => {
    // pnpm 解析注入固定值:聚焦 view 输出解析,断言不随宿主平台探测结果漂移
    const run = vi.fn(async () =>
      okRun(JSON.stringify(['0.1.2-rc.1', '0.1.5-rc.1', '0.1.5-rc.2', { bad: 1 }, 'x/y']))
    )
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
    })
    const versions = await installer.listAvailableVersions()
    expect(versions).toEqual(['0.1.2-rc.1', '0.1.5-rc.1', '0.1.5-rc.2'])
    expect(run).toHaveBeenCalledWith(
      '/fake/pnpm',
      expect.arrayContaining(['view', '@deepseek-ai/dsh', 'versions', '--json']),
      expect.anything()
    )
  })

  it('resolveDefaultVersion 优先 dist-tags.latest,否则取版本列表末位', async () => {
    const run = vi.fn(async (_cmd: string, args: string[]) =>
      args.includes('dist-tags')
        ? okRun(JSON.stringify({ latest: '0.1.5-rc.1', next: '0.1.5-rc.2' }))
        : okRun(JSON.stringify(['0.1.2-rc.1', '0.1.5-rc.2']))
    )
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run: run as never
    })
    expect(await installer.resolveDefaultVersion()).toBe('0.1.5-rc.1')

    const noTags = vi.fn(async () => okRun(JSON.stringify(['0.1.2-rc.1', '0.1.5-rc.2'])))
    const fallback = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run: noTags as never
    })
    expect(await fallback.resolveDefaultVersion()).toBe('0.1.5-rc.2')
  })

  it('resolveLatestVersion 取版本列表最大值(dist-tags.latest 滞后于新发布也不受影响)', async () => {
    const run = vi.fn(async (_cmd: string, args: string[]) =>
      args.includes('dist-tags')
        ? okRun(JSON.stringify({ latest: '0.1.5-rc.2' }))
        : okRun(JSON.stringify(['0.1.5-rc.2', '0.1.6-alpha.2', '0.1.7-alpha.2']))
    )
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run: run as never
    })
    expect(await installer.resolveLatestVersion()).toBe('0.1.7-alpha.2')

    // 不假设 registry 返回顺序：乱序也按版本比较取最大。
    const unordered = vi.fn(async (_cmd: string, args: string[]) =>
      args.includes('dist-tags')
        ? okRun('{}')
        : okRun(JSON.stringify(['0.1.7-alpha.2', '0.1.5-rc.4', '0.1.6']))
    )
    const shuffled = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run: unordered as never
    })
    expect(await shuffled.resolveLatestVersion()).toBe('0.1.7-alpha.2')
  })

  it('install 流程:写 installing.json → pnpm add → 校验入口 → 移除标记', async () => {
    const version = '0.1.5-rc.1'
    const runtimesDir = tmpDir()
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run: async () => okRun('')
    })
    const entry = await fakeInstallArtifacts(runtimesDir, version)

    const installed = await installer.install(version)
    expect(installed).toMatchObject({ version, dir: runtimeDirFor(runtimesDir, version), entry })
    expect(await installer.isInstalled(version)).toBe(true)
    expect(await installer.hasIncompleteInstall(version)).toBe(false)
  })

  it('install 失败时保留 installing.json(断点恢复依据)', async () => {
    const version = '0.1.5-rc.1'
    const runtimesDir = tmpDir()
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run: async () => ({ code: 1, stdout: '', stderr: 'EACCES 模拟' })
    })
    await expect(installer.install(version)).rejects.toThrow(/失败/)
    expect(await installer.hasIncompleteInstall(version)).toBe(true)
    expect(await readInstallingMarker(runtimesDir, version)).toMatchObject({ version })
  })

  it('isInstalled 按入口存在性 stat 判断:有入口→已安装,无入口/无目录→未安装', async () => {
    // 已通过 fakeInstallArtifacts 造好 0.1.5-rc.2 的入口;0.1.4-rc.1 目录与入口都不存在。
    const runtimesDir = tmpDir()
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run: async () => okRun('')
    })
    await fakeInstallArtifacts(runtimesDir, '0.1.5-rc.2')
    expect(await installer.isInstalled('0.1.5-rc.2')).toBe(true)
    expect(await installer.isInstalled('0.1.4-rc.1')).toBe(false)
  })

  it('非法版本号(路径穿越)一律拒绝', async () => {
    const installer = createRuntimeInstaller({ runtimesDir: tmpDir(), cacheDir: tmpDir() })
    await expect(installer.install('1.0.0/../../evil')).rejects.toThrow(/非法版本号/)
    await expect(installer.isInstalled('../x')).rejects.toThrow(/非法版本号/)
    expect(() => runtimeDirFor(tmpDir(), 'a/b')).toThrow(/非法版本号/)
    expect(() => runtimeEntryFor(tmpDir(), 'a\\b')).toThrow(/非法版本号/)
  })

  it('ensureInstalled 并发只安装一次(多实例同时首启复用同一份运行时)', async () => {
    const runtimesDir = tmpDir()
    const version = '0.1.5-rc.1'
    let installCalls = 0
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run: async (_command: string, args: string[]) => {
        if (args.includes('add')) {
          installCalls += 1
          await fakeInstallArtifacts(runtimesDir, version)
          return okRun('')
        }
        return okRun('[]')
      }
    })

    const [first, second] = await Promise.all([
      installer.ensureInstalled(version),
      installer.ensureInstalled(version)
    ])
    expect(installCalls).toBe(1)
    expect(first.entry).toBe(second.entry)
    expect(await installer.isInstalled(version)).toBe(true)
  })

  it('listInstalled 跳过未完成安装与无关目录名', async () => {
    const runtimesDir = tmpDir()
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run: async () => okRun('')
    })
    await fakeInstallArtifacts(runtimesDir, '0.1.5-rc.1')

    // 手工制造「未完成」目录与无关目录
    const broken = join(runtimesDir, 'dsh-0.1.4-rc.1')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'installing.json'), '{}', 'utf8')
    await mkdir(join(runtimesDir, '无关目录'), { recursive: true })

    const installed = await installer.listInstalled()
    expect(installed.map((item: InstalledRuntime) => item.version)).toEqual(['0.1.5-rc.1'])
  })

  it('进度分支:只数 fetched/found_in_store 包体、按身份去重，不给百分比', async () => {
    const version = '0.1.5-rc.1'
    const runtimesDir = tmpDir()
    const run = vi.fn(async (command: string, args: string[]) => {
      void command
      void args
      return okRun('[]')
    })
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, _args: string[], opts: { onLine?: (line: string) => void }) => {
        // 元数据请求不算下载
        opts.onLine?.(
          JSON.stringify({ name: 'pnpm:progress', status: 'resolved', packageId: 'a@1.0.0' })
        )
        opts.onLine?.(
          JSON.stringify({ name: 'pnpm:progress', status: 'fetched', packageId: 'b@1.0.0' })
        )
        // 缓存命中的包体同样计入（重复安装/修复时不会漏数）
        opts.onLine?.(
          JSON.stringify({ name: 'pnpm:progress', status: 'found_in_store', packageId: 'c@1.0.0' })
        )
        // 同一包体的重复日志只算一次
        opts.onLine?.(
          JSON.stringify({ name: 'pnpm:progress', status: 'found_in_store', packageId: 'b@1.0.0' })
        )
        opts.onLine?.('added 2 packages')
        await fakeInstallArtifacts(runtimesDir, version)
        return {
          code: 0,
          stdout: JSON.stringify({
            name: 'pnpm:progress',
            status: 'fetched',
            packageId: 'b@1.0.0'
          }),
          stderr: JSON.stringify({
            name: 'pnpm:progress',
            status: 'found_in_store',
            packageId: 'c@1.0.0'
          })
        }
      }
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run,
      runPnpm,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
    })

    const seen: Array<Record<string, unknown>> = []
    await installer.ensureInstalled(version, (progress) => seen.push({ ...progress }))
    const details = seen.map((item) => item.detail as string | undefined)

    expect(details[0]).toBe(`安装 @deepseek-ai/dsh@${version}`)
    expect(details).toContain('下载依赖 (1)：b@1.0.0')
    expect(details).toContain('下载依赖 (2)：c@1.0.0')
    expect(details.filter((detail) => detail?.startsWith('下载依赖'))).toHaveLength(2)
    expect(details).toContain('校验安装结果')
    expect(details.at(-1)).toBe('安装完成')
    // 不再提供百分比（不伪造总量与进度）
    expect(seen.every((item) => item.percent === undefined)).toBe(true)
    // 非 fetch 行不推进进度
    expect(details.filter((detail) => detail?.includes('added'))).toHaveLength(0)
  })

  it('进度分支不因解析失败而受影响：无需额外解析步骤', async () => {
    const version = '0.1.5-rc.3'
    const runtimesDir = tmpDir()
    // run 只在无进度回调的汇总分支使用；带进度时完全不走它
    const run = vi.fn(async (command: string, args: string[]) => {
      void command
      void args
      return okRun('not json')
    })
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, _args: string[], opts: { onLine?: (line: string) => void }) => {
        opts.onLine?.('npm http fetch GET 200 https://registry.npmjs.org/b/-/b-1.0.0.tgz 1ms')
        await fakeInstallArtifacts(runtimesDir, version)
        return okRun('')
      }
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run,
      runPnpm,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
    })

    await installer.ensureInstalled(version, () => undefined)
    expect(run).not.toHaveBeenCalled()
  })

  it('进度分支失败:错误消息只保留 stderr 尾部结论(http 日志不整段进入消息)', async () => {
    const runtimesDir = tmpDir()
    const run = vi.fn(async () => okRun('[]'))
    const stderrLines = [
      ...Array.from(
        { length: 40 },
        (_, index) => `npm http fetch GET 200 https://registry.npmjs.org/pkg-${index} 1ms`
      ),
      'npm error 404 Not Found'
    ]
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, _args: string[], opts: { onLine?: (line: string) => void }) => {
        for (const line of stderrLines) opts.onLine?.(line)
        return { code: 1, stdout: '', stderr: stderrLines.join('\n') }
      }
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run,
      runPnpm,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
    })

    const message = await installer
      .ensureInstalled('0.1.5-rc.1', () => undefined)
      .catch((error: Error) => error.message)
    expect(message).toContain('npm error 404 Not Found')
    expect(message).not.toContain('pkg-0')
  })

  it('失败消息里的凭据形态被打掉（键值凭据与 URL 查询串）', async () => {
    const runtimesDir = tmpDir()
    const run = vi.fn(async () => okRun('[]'))
    const stderr = [
      'npm error code ENEEDAUTH',
      'npm error registry https://registry.example.com/pkg?token=abcdef1234567890',
      'npm error npmToken=zzzz9876543210'
    ].join('\n')
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, _args: string[], opts: { onLine?: (line: string) => void }) => {
        for (const line of stderr.split('\n')) opts.onLine?.(line)
        return { code: 1, stdout: '', stderr }
      }
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      run,
      runPnpm,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
    })

    const message = await installer
      .ensureInstalled('0.1.5-rc.1', () => undefined)
      .catch((error: Error) => error.message)
    // 这段说明会经 IPC 到达界面，凭据不能原样带出去。
    expect(message).not.toContain('abcdef1234567890')
    expect(message).not.toContain('zzzz9876543210')
    // 失败原因本身保留。
    expect(message).toContain('ENEEDAUTH')
  })
})

describe('pnpm 子进程 PATH（GUI 启动时 node 不在 PATH 的场景）', () => {
  const pathDirs = (path: string | undefined): string[] => (path ?? '').split(delimiter)
  const envOf = (call: unknown[] | undefined): NodeJS.ProcessEnv =>
    (call?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? {}

  it('view 调用：pnpm 目录与常见 node 落点前置，原 PATH 目录全部保留', async () => {
    const run = vi.fn(async () => okRun(JSON.stringify(['0.1.5'])))
    const command = join('/opt', 'custom', 'pnpm')
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run,
      resolvePnpm: async () => ({ command, prefixArgs: [] })
    })
    await installer.listAvailableVersions()

    const dirs = pathDirs(envOf(run.mock.calls[0]).PATH)
    // pnpm 自身目录在最前：PATH 缺它时 pnpm 入口脚本的 `#!/usr/bin/env node` 解析不到 node
    expect(dirs[0]).toBe(dirname(command))
    // 常见 node 落点兜底：pnpm 与 node 不在同目录时仍能找到 node
    expect(dirs).toContain(join(homedir(), '.local', 'bin'))
    expect(dirs).toContain('/opt/homebrew/bin')
    for (const original of pathDirs(process.env.PATH)) expect(dirs).toContain(original)
  })

  it('install 调用（无进度走 run、进度走 runPnpm）同样带上增强后的 PATH', async () => {
    const version = '0.1.5-rc.1'
    const command = join('/opt', 'custom', 'pnpm')
    const resolvePnpm = async () => ({ command, prefixArgs: [] })

    // 无进度分支
    const plainDir = tmpDir()
    const run = vi.fn(async (_cmd: string, args: string[]) => {
      if (args.includes('add')) await fakeInstallArtifacts(plainDir, version)
      return okRun('')
    })
    const plain = createRuntimeInstaller({
      runtimesDir: plainDir,
      cacheDir: tmpDir(),
      run,
      resolvePnpm
    })
    await plain.install(version)
    const installCall = run.mock.calls.find(([, args]) => (args as string[]).includes('add'))
    expect(pathDirs(envOf(installCall).PATH)[0]).toBe(dirname(command))

    // 进度分支
    const progressDir = tmpDir()
    let progressPath: string | undefined
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        progressPath = opts.env.PATH
        await fakeInstallArtifacts(progressDir, version)
        return okRun('')
      }
    )
    const progress = createRuntimeInstaller({
      runtimesDir: progressDir,
      cacheDir: tmpDir(),
      run: vi.fn(async () => okRun('')),
      runPnpm,
      resolvePnpm
    })
    await progress.ensureInstalled(version, () => undefined)
    expect(pathDirs(progressPath)[0]).toBe(dirname(command))
  })

  it('捆绑 pnpm 的 env（ELECTRON_RUN_AS_NODE）叠加到子进程环境', async () => {
    const run = vi.fn(async () => okRun(JSON.stringify(['0.1.5'])))
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run,
      resolvePnpm: async () => ({
        command: process.execPath,
        prefixArgs: ['/app/pnpm/bin/pnpm.cjs'],
        env: { ELECTRON_RUN_AS_NODE: '1' }
      })
    })
    await installer.listAvailableVersions()
    expect(envOf(run.mock.calls[0]).ELECTRON_RUN_AS_NODE).toBe('1')
  })
})

describe('元数据读取提速（分队列 + TTL 缓存）', () => {
  const viewCount = (run: ReturnType<typeof vi.fn>): number =>
    run.mock.calls.filter(([, args]) => (args as string[]).includes('view')).length

  it('元数据读取不排在安装链后面：安装挂起时版本列表仍立即返回', async () => {
    const runtimesDir = tmpDir()
    const version = '0.1.5-rc.1'
    let releaseInstall!: () => void
    let installStarted!: () => void
    const started = new Promise<void>((resolve) => {
      installStarted = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseInstall = resolve
    })
    const run = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'which') return okRun('/usr/local/bin/pnpm')
      if (args.includes('view')) return okRun(JSON.stringify([version]))
      if (args.includes('add')) {
        installStarted()
        await gate
        await fakeInstallArtifacts(runtimesDir, version)
        return okRun('')
      }
      return okRun('')
    })
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), run })

    // 安装占住安装链并卡在 gate 上。
    const installing = installer.install(version)
    await started
    // 若元数据与安装同队，这一行会一直挂到 gate 放开（测试超时即失败）。
    await expect(installer.listAvailableVersions()).resolves.toEqual([version])

    releaseInstall()
    await installing
  })

  it('versions 列表在 TTL 内只打一次 pnpm view；metadataTtlMs=0 时每次都打', async () => {
    const cachedRun = vi.fn(async (cmd: string) =>
      cmd === 'which' ? okRun('/usr/local/bin/pnpm') : okRun(JSON.stringify(['0.1.5']))
    )
    const cached = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run: cachedRun
    })
    await cached.listAvailableVersions()
    await cached.listAvailableVersions()
    expect(viewCount(cachedRun)).toBe(1)

    const freshRun = vi.fn(async (cmd: string) =>
      cmd === 'which' ? okRun('/usr/local/bin/pnpm') : okRun(JSON.stringify(['0.1.5']))
    )
    const uncached = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run: freshRun,
      metadataTtlMs: 0
    })
    await uncached.listAvailableVersions()
    await uncached.listAvailableVersions()
    expect(viewCount(freshRun)).toBe(2)
  })

  it('registry 变化（切镜像）后缓存立即失效，且调用带上新 --registry', async () => {
    let registry = 'https://mirror-a.example'
    const run = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'which') return okRun('/usr/local/bin/pnpm')
      if (args.includes('view')) return okRun(JSON.stringify(['0.1.5']))
      return okRun('')
    })
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run,
      getRegistry: () => registry
    })
    await installer.listAvailableVersions()
    await installer.listAvailableVersions()
    expect(viewCount(run)).toBe(1)

    registry = 'https://mirror-b.example'
    await installer.listAvailableVersions()
    expect(viewCount(run)).toBe(2)
    expect(run.mock.calls.at(-1)?.[1]).toEqual(
      expect.arrayContaining(['--registry', 'https://mirror-b.example'])
    )
  })
})

const ignoredBuilds = (packageNames: unknown, code = 0): CommandResult => ({
  code,
  stdout:
    JSON.stringify({ name: 'pnpm:ignored-scripts', packageNames }) +
    (code
      ? '\n' +
        JSON.stringify({
          name: 'pnpm',
          level: 'error',
          code: 'ERR_PNPM_IGNORED_BUILDS',
          err: { message: 'Ignored build scripts' }
        })
      : ''),
  stderr: ''
})
const buildCompleted = (name: string, version = '1.0.0'): string =>
  JSON.stringify({
    name: 'pnpm:lifecycle',
    depPath: `${name}@${version}`,
    wd: buildRoots.get(`${name}@${version}`),
    stage: 'postinstall',
    exitCode: 0
  })

describe('pnpm 私有安装与构建审批', () => {
  it('只执行私有add，缓存和state隔离，不暴露全局安装API', async () => {
    const runtimesDir = tmpDir()
    const cacheDir = tmpDir()
    const run = vi.fn(
      async (_command: string, _args: string[], _options?: { env?: NodeJS.ProcessEnv }) => {
        void _command
        void _args
        void _options
        await fakeInstallArtifacts(runtimesDir, '1.0.0')
        return okRun('[]')
      }
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      run,
      registry: 'https://registry.example'
    })
    await installer.install('1.0.0')
    await installer.listAvailableVersions()
    const args = run.mock.calls[0]?.[1] as unknown as string[]
    expect(args).toEqual(
      expect.arrayContaining([
        'add',
        '--dir',
        runtimeDirFor(runtimesDir, '1.0.0'),
        '--save-exact',
        '--reporter=ndjson',
        '--config.strict-dep-builds=true',
        '--config.ignore-scripts=false',
        '--config.allow-builds={}',
        '@deepseek-ai/dsh@1.0.0'
      ])
    )
    expect(args).not.toEqual(expect.arrayContaining(['-g']))
    expect(args).not.toContain('--prefix')
    expect(args).not.toContain('--ignore-workspace')
    const dir = runtimeDirFor(runtimesDir, '1.0.0')
    const policy = JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'))
    const [agePath] = Object.keys(policy.include)
    expect(agePath).toMatch(/^\.\/pnpm-release-age-[a-f0-9]{64}\.yaml$/)
    expect(policy).toEqual({
      packages: ['.'],
      allowBuilds: {},
      include: { [agePath!]: ['minimumReleaseAgeExclude'] }
    })
    expect(await readFile(join(dir, agePath!), 'utf8')).toBe('')
    expect(installer).not.toHaveProperty('installGlobal')
    expect(installer).not.toHaveProperty('resolveGlobalPrefix')
    for (const call of run.mock.calls as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv }
    ][]) {
      expect(call[0]).toBe('/fake/pnpm')
      expect(call[1]).toEqual(
        expect.arrayContaining([
          `--config.store-dir=${join(cacheDir, 'store')}`,
          `--config.cache-dir=${join(cacheDir, 'metadata')}`,
          `--config.state-dir=${join(cacheDir, 'state')}`
        ])
      )
      expect(call[2].env).toMatchObject({
        CI: 'true',
        npm_config_cache_dir: join(cacheDir, 'metadata'),
        npm_config_state_dir: join(cacheDir, 'state'),
        pnpm_config_pm_on_fail: 'ignore'
      })
    }
  })

  it.each([false, undefined])(
    'ignored scripts exit0且确认=%s时保留marker、不rebuild',
    async (approval) => {
      const runtimesDir = tmpDir()
      const runPnpm = vi.fn(async () => ignoredBuilds(['esbuild@1.0.0']))
      const confirmBuildScripts = approval === undefined ? undefined : vi.fn(async () => approval)
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir: tmpDir(),
        runPnpm,
        confirmBuildScripts
      })
      await expect(installer.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
      expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
      expect(runPnpm).toHaveBeenCalledTimes(1)
      expect(
        JSON.parse(
          await readFile(join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'), 'utf8')
        ).allowBuilds
      ).toEqual({})
      if (confirmBuildScripts)
        expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', ['esbuild@1.0.0'])
    }
  )

  it('严格add的ignored错误获批准后只rebuild固定名单，保留私有manifest其余字段', async () => {
    const runtimesDir = tmpDir()
    const dir = runtimeDirFor(runtimesDir, '1.0.0')
    await mkdir(dir, { recursive: true })
    const initial = {
      name: 'private-runtime',
      private: true,
      custom: { keep: true },
      dependencies: { other: '1.0.0' },
      pnpm: { allowBuilds: { denied: false }, custom: true }
    }
    await writeFile(join(dir, 'package.json'), JSON.stringify(initial))
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      JSON.stringify({ packages: ['.'], allowBuilds: { 'previous@1.0.0': true } })
    )
    await fakeApprovalProof(dir, 'https://registry.example/')
    const confirmBuildScripts = vi.fn(async (_version: string, packages: readonly string[]) => {
      expect(Object.isFrozen(packages)).toBe(true)
      expect(await readInstallingMarker(runtimesDir, '1.0.0')).toMatchObject({ version: '1.0.0' })
      return true
    })
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      const mapping = JSON.parse(
        args
          .find((arg) => arg.startsWith('--config.allow-builds='))!
          .slice('--config.allow-builds='.length)
      )
      expect(mapping).toEqual(
        args[0] === 'add'
          ? { 'previous@1.0.0': true }
          : { 'previous@1.0.0': true, '@scope/builder@1.0.0': true, 'esbuild@1.0.0': true }
      )
      expect(args).toContain('--config.ignore-scripts=false')
      if (args[0] === 'add')
        return ignoredBuilds(['esbuild@1.0.0', '@scope/builder@1.0.0', 'esbuild@1.0.0'], 1)
      expect(args.slice(0, 4)).toEqual(['rebuild', '--pending', '@scope/builder', 'esbuild'])
      await fakeInstallArtifacts(runtimesDir, '1.0.0')
      return {
        code: 0,
        stdout: buildCompleted('@scope/builder'),
        stderr: buildCompleted('esbuild')
      }
    })
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm,
      confirmBuildScripts
    })
    await installer.install('1.0.0')
    expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', [
      '@scope/builder@1.0.0',
      'esbuild@1.0.0'
    ])
    expect(runPnpm).toHaveBeenCalledTimes(2)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(false)
    expect(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))).toEqual(initial)
    expect(JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'))).toMatchObject({
      packages: ['.'],
      allowBuilds: { 'previous@1.0.0': true, '@scope/builder@1.0.0': true, 'esbuild@1.0.0': true }
    })
  })

  it('私有CLI固定脚本策略而保留HOME、registry、auth与proxy环境', async () => {
    const runtimesDir = tmpDir()
    const inherited = {
      HOME: process.env.HOME,
      PNPM_CONFIG_IGNORE_SCRIPTS: 'true',
      PNPM_CONFIG_ALLOW_BUILDS: '{"*":true}',
      HTTPS_PROXY: 'http://fixture.proxy',
      npm_config_registry: 'https://fixture.registry',
      NPM_TOKEN: 'fixture-auth'
    }
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        expect(options.env).toMatchObject(inherited)
        expect(args).toEqual(
          expect.arrayContaining([
            '--config.ignore-scripts=false',
            '--config.dangerously-allow-all-builds=false',
            '--config.allow-builds={}'
          ])
        )
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      }
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [], env: inherited })
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
  })

  it('审批与完成证据按精确版本对账，同名另一个版本成功不能放行', async () => {
    for (const completeBoth of [false, true]) {
      const runtimesDir = tmpDir()
      const packages = ['esbuild@1.0.0', 'esbuild@2.0.0-rc.1+build.2']
      const confirmBuildScripts = vi.fn(async () => true)
      const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
        if (args[0] === 'add') return ignoredBuilds(packages, 1)
        expect(args.slice(0, 3)).toEqual(['rebuild', '--pending', 'esbuild'])
        await fakeInstallArtifacts(runtimesDir, '1.0.0')
        await fakeBuildArtifact(runtimeDirFor(runtimesDir, '1.0.0'), 'esbuild@2.0.0-rc.1+build.2')
        if (!completeBoth)
          await fakeBuildArtifact(runtimeDirFor(runtimesDir, '1.0.0'), 'esbuild@9.0.0')
        return okRun(
          buildCompleted('esbuild') +
            '\n' +
            (completeBoth
              ? buildCompleted('esbuild', '2.0.0-rc.1+build.2')
              : buildCompleted('esbuild', '9.0.0'))
        )
      })
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir: tmpDir(),
        runPnpm,
        confirmBuildScripts
      })
      if (completeBoth)
        await expect(installer.install('1.0.0')).resolves.toMatchObject({ version: '1.0.0' })
      else await expect(installer.install('1.0.0')).rejects.toThrow('无法确认依赖构建完成')
      expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', packages)
      const manifest = JSON.parse(
        await readFile(join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'), 'utf8')
      )
      expect(manifest.allowBuilds).toEqual({
        'esbuild@1.0.0': true,
        'esbuild@2.0.0-rc.1+build.2': true
      })
      expect(manifest.allowBuilds).not.toHaveProperty('esbuild')
      expect(await installer.hasIncompleteInstall('1.0.0')).toBe(!completeBoth)
    }
  })

  it('workspace裸包名永久允许规则拒绝，不能借本次精确授权继承', async () => {
    const runtimesDir = tmpDir()
    const dir = runtimeDirFor(runtimesDir, '1.0.0')
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      JSON.stringify({ packages: ['.'], allowBuilds: { esbuild: true } })
    )
    const runPnpm = vi.fn(async () => ignoredBuilds(['esbuild@1.0.0']))
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm,
      confirmBuildScripts: async () => true
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('workspace 配置无效')
    expect(runPnpm).not.toHaveBeenCalled()
  })

  it('legacy manifest pnpm策略原样保留但不授予脚本权限', async () => {
    const runtimesDir = tmpDir()
    const dir = runtimeDirFor(runtimesDir, '1.0.0')
    await mkdir(dir, { recursive: true })
    const manifest = {
      private: true,
      pnpm: {
        dangerouslyAllowAllBuilds: true,
        allowBuilds: { esbuild: true },
        onlyBuiltDependencies: ['*']
      }
    }
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
    const runPnpm = vi.fn(async () => ignoredBuilds(['esbuild@1.0.0']))
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), runPnpm })
    await expect(installer.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
    expect(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))).toEqual(manifest)
    expect(JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'))).toMatchObject({
      packages: ['.'],
      allowBuilds: {}
    })
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
  })

  it.each([
    'packages:\n  - .\nallowBuilds: {}\n',
    JSON.stringify({ packages: ['..'], allowBuilds: {} }),
    JSON.stringify({ packages: ['.', '../other'], allowBuilds: {} }),
    JSON.stringify({ packages: ['.'], allowBuilds: { '*': true } }),
    JSON.stringify({ packages: ['.'], allowBuilds: { esbuild: false } }),
    JSON.stringify({ packages: ['.'], allowBuilds: { 'esbuild@1.0.0': false } }),
    JSON.stringify({ packages: ['.'], allowBuilds: { 'esbuild@1.0.0': 'true' } }),
    JSON.stringify({ packages: ['.'], allowBuilds: {}, dangerouslyAllowAllBuilds: true }),
    JSON.stringify({ packages: ['.'], allowBuilds: {}, onlyBuiltDependencies: ['*'] }),
    '{"packages":["."],"allowBuilds":{"esbuild":true},"allowBuilds":{}}',
    JSON.stringify({
      packages: ['.'],
      allowBuilds: {},
      include: { '../release-age.yaml': ['minimumReleaseAgeExclude'] }
    }),
    JSON.stringify({
      packages: ['.'],
      allowBuilds: {},
      include: { [`./pnpm-release-age-${'a'.repeat(64)}.yaml`]: ['allowBuilds'] }
    })
  ])('拒绝不支持或不安全的workspace而不覆盖原文件 %#', async (raw) => {
    const runtimesDir = tmpDir()
    const dir = runtimeDirFor(runtimesDir, '1.0.0')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'pnpm-workspace.yaml')
    await writeFile(path, raw)
    const run = vi.fn(async () => okRun(''))
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), run })
    await expect(installer.install('1.0.0')).rejects.toThrow('workspace 配置无效')
    expect(await readFile(path, 'utf8')).toBe(raw)
    expect(run).not.toHaveBeenCalled()
  })

  it('安装后workspace被改写为不支持的YAML时保留marker', async () => {
    const runtimesDir = tmpDir()
    const runPnpm = vi.fn(async () => {
      await fakeInstallArtifacts(runtimesDir, '1.0.0')
      await writeFile(
        join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'),
        'packages:\n  - .\n'
      )
      return okRun('')
    })
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), runPnpm })
    await expect(installer.install('1.0.0')).rejects.toThrow('workspace 配置无效')
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
  })

  it.each(['missing', 'symlink', 'hardlink', 'directory'] as const)(
    '不把缺失或非独占的发布年龄文件交给 pnpm：%s',
    async (kind) => {
      const runtimesDir = tmpDir()
      const dir = runtimeDirFor(runtimesDir, '1.0.0')
      const name = `./pnpm-release-age-${'a'.repeat(64)}.yaml`
      const foreign = join(runtimesDir, 'sentinel.yaml')
      await mkdir(dir, { recursive: true })
      await writeFile(foreign, 'sentinel\n')
      await writeFile(
        join(dir, 'pnpm-workspace.yaml'),
        JSON.stringify({
          packages: ['.'],
          allowBuilds: {},
          include: { [name]: ['minimumReleaseAgeExclude'] }
        })
      )
      if (kind === 'symlink') await symlink(foreign, join(dir, name), 'file')
      if (kind === 'hardlink') await link(foreign, join(dir, name))
      if (kind === 'directory') await mkdir(join(dir, name))
      const runPnpm = vi.fn()
      const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), runPnpm })
      await expect(installer.install('1.0.0')).rejects.toThrow()
      expect(runPnpm).not.toHaveBeenCalled()
      expect(await readFile(foreign, 'utf8')).toBe('sentinel\n')
    }
  )

  it.each([
    okRun(''),
    ignoredBuilds(['esbuild@1.0.0']),
    {
      code: 1,
      stdout: JSON.stringify({
        name: 'pnpm',
        level: 'error',
        code: 'ERR_PNPM_BUILD_FAILED',
        err: { message: 'failed to build' }
      }),
      stderr: ''
    },
    {
      code: 0,
      stdout:
        buildCompleted('esbuild') +
        '\n' +
        JSON.stringify({
          name: 'pnpm:lifecycle',
          depPath: 'esbuild@1.0.0',
          stage: 'install',
          exitCode: 1
        }),
      stderr: ''
    }
  ])('rebuild缺失成功证据、再次忽略或失败均fail closed %#', async (rebuilt) => {
    const runtimesDir = tmpDir()
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) =>
      args[0] === 'add' ? ignoredBuilds(['esbuild@1.0.0']) : rebuilt
    )
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm,
      confirmBuildScripts: async () => true
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('失败')
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
    expect(runPnpm).toHaveBeenCalledTimes(2)
  })

  it.each(
    [
      ['__proto__'],
      ['constructor'],
      ['../escape'],
      ['bad/name'],
      ['node_modules@1.0.0'],
      ['favicon.ico@1.0.0'],
      ['esbuild'],
      ['esbuild@next'],
      ['esbuild@^1.0.0'],
      ['esbuild@1.0.0_unsafe'],
      ['esbuild@01.0.0'],
      ['esbuild@1.0.0-01'],
      ['esbuild@git+ssh:example'],
      ['esbuild@file:../x'],
      ['@scope/pkg@1.0.0;echo'],
      ['x'.repeat(215)],
      Array.from({ length: 257 }, () => 'a'),
      { name: 'a' },
      [null]
    ].map((packageNames) => [packageNames])
  )('拒绝恶意或超限审批名单 %#', async (packageNames) => {
    const runtimesDir = tmpDir()
    const confirmBuildScripts = vi.fn(async () => true)
    const runPnpm = vi.fn(async () => ignoredBuilds(packageNames))
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm,
      confirmBuildScripts
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('名单无效')
    expect(confirmBuildScripts).not.toHaveBeenCalled()
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
    expect(Object.prototype).not.toHaveProperty('polluted')
  })

  it('stdout真实NDJSON错误保留原因、去掉stack及凭据，stderr调试日志不遮蔽错误', async () => {
    const runtimesDir = tmpDir()
    const run = vi.fn(async () => ({
      code: 1,
      stdout: JSON.stringify({
        level: 'error',
        name: 'pnpm',
        code: 'ERR_PNPM_FETCH_404',
        err: {
          message:
            '404 https://user:pass@registry.example/pkg?token=secret-query npmToken=secret-key',
          stack: 'stack-secret'
        }
      }),
      stderr: 'debug tail'
    }))
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), run })
    const message = await installer.install('1.0.0').catch((error: Error) => error.message)
    expect(message).toContain('404')
    for (const secret of ['secret-query', 'secret-key', 'user:pass', 'stack-secret', 'debug tail'])
      expect(message).not.toContain(secret)
  })

  it('查询失败及JSON解析失败不回显外部凭据', async () => {
    for (const result of [
      { code: 1, stdout: 'npmToken=private-value', stderr: '' },
      okRun('{"token":"private-value" broken')
    ]) {
      const installer = createRuntimeInstaller({
        runtimesDir: tmpDir(),
        cacheDir: tmpDir(),
        run: async () => result
      })
      const message = await installer.listAvailableVersions().catch((error: Error) => error.message)
      expect(message).not.toContain('private-value')
    }
  })

  it('旧npm私有目录已有入口直接复用，无metadata或全局命令', async () => {
    const runtimesDir = tmpDir()
    const entry = await fakeInstallArtifacts(runtimesDir, '1.0.0')
    const run = vi.fn(async () => okRun(''))
    const resolvePnpm = vi.fn(async () => null)
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), run, resolvePnpm })
    expect((await installer.ensureInstalled('1.0.0')).entry).toBe(entry)
    expect(run).not.toHaveBeenCalled()
    expect(resolvePnpm).not.toHaveBeenCalled()
  })

  it('非法版本不会mkdir或运行命令', async () => {
    const runtimesDir = tmpDir()
    const run = vi.fn(async () => okRun(''))
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), run })
    for (const invalid of ['../escape', 'latest', '--help', '1.0.0_unsafe', '01.0.0', '1.0.0-01']) {
      await expect(installer.install(invalid)).rejects.toThrow('非法版本号')
    }
    expect(run).not.toHaveBeenCalled()
    await expect(stat(runtimesDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['root', 'version', 'manifest', 'workspace', 'marker', 'node_modules', 'cache'])(
    '拒绝%s符号链接，不写其他目录',
    async (target) => {
      const root = tmpDir()
      const outside = tmpDir()
      await mkdir(root, { recursive: true })
      await mkdir(outside, { recursive: true })
      const runtimesDir = join(root, 'runtimes')
      const cacheDir = join(root, 'cache')
      const dir = runtimeDirFor(runtimesDir, '1.0.0')
      if (target !== 'root') await mkdir(dir, { recursive: true })
      const links: Record<string, string> = {
        root: runtimesDir,
        version: dir,
        manifest: join(dir, 'package.json'),
        workspace: join(dir, 'pnpm-workspace.yaml'),
        marker: join(dir, 'installing.json'),
        node_modules: join(dir, 'node_modules'),
        cache: cacheDir
      }
      const fileTarget = target === 'manifest' || target === 'workspace' || target === 'marker'
      const destination = fileTarget ? join(outside, 'protected.json') : outside
      if (fileTarget) await writeFile(destination, '{}')
      if (target === 'version') await rm(dir, { recursive: true })
      await symlink(
        destination,
        links[target]!,
        fileTarget ? 'file' : process.platform === 'win32' ? 'junction' : 'dir'
      )
      const run = vi.fn(async () => okRun(''))
      const installer = createRuntimeInstaller({ runtimesDir, cacheDir, run })
      await expect(installer.install('1.0.0')).rejects.toThrow('符号链接')
      expect(run).not.toHaveBeenCalled()
      if (fileTarget) expect(await readFile(destination, 'utf8')).toBe('{}')
      await expect(stat(join(outside, 'installing.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )
})

describe('metadata缓存、队列和退出取消', () => {
  it.each(['info', 'error'] as const)('大批发布年龄日志不掩盖审批证据：%s', async (level) => {
    const picks = Array.from({ length: 500 }, (_, i) => `@scope/${'a'.repeat(130)}-${i}@1.0.0`)
    const result = ignoredBuilds(['esbuild@1.0.0'], 1)
    const notice = JSON.stringify({
      name: 'pnpm',
      level,
      message: `Added 500 entries to minimumReleaseAgeExclude in pnpm-workspace.yaml:\n${picks.join('\n')}`
    })
    expect(notice.length).toBeGreaterThan(65_536)
    const confirmBuildScripts = vi.fn(async () => false)
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      confirmBuildScripts,
      runPnpm: async () => ({ ...result, stdout: `${notice}\n${result.stdout}` })
    })
    await expect(installer.install('1.0.0')).rejects.toThrow()
    if (level === 'info')
      expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', ['esbuild@1.0.0'])
    else expect(confirmBuildScripts).not.toHaveBeenCalled()
  })

  it('ignored错误混入其他错误时不请求确认', async () => {
    const confirmBuildScripts = vi.fn(async () => true)
    const pending = ignoredBuilds(['esbuild@1.0.0'], 1)
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      confirmBuildScripts,
      runPnpm: async () => ({
        ...pending,
        stderr: JSON.stringify({
          name: 'pnpm',
          level: 'error',
          code: 'ERR_PNPM_FETCH_404',
          err: { message: 'package not found' }
        })
      })
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('package not found')
    expect(confirmBuildScripts).not.toHaveBeenCalled()
  })

  it('确认回调抛错时脱敏，退出后的批准不执行rebuild', async () => {
    const runtimesDir = tmpDir()
    const runPnpm = vi.fn(async () => ignoredBuilds(['esbuild@1.0.0']))
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm,
      confirmBuildScripts: async () => {
        throw new Error('npmToken=private-confirm-secret')
      }
    })
    const message = await installer.install('1.0.0').catch((error: Error) => error.message)
    expect(message).not.toContain('private-confirm-secret')
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
    let release!: () => void
    let confirmStarted!: () => void
    const ready = new Promise<void>((resolve) => {
      confirmStarted = resolve
    })
    const confirmation = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    const cancelled = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      runPnpm,
      confirmBuildScripts: async () => {
        confirmStarted()
        return confirmation
      }
    })
    const result = cancelled.install('1.0.0')
    const rejected = expect(result).rejects.toThrow('取消')
    await ready
    cancelled.dispose()
    release()
    await rejected
    expect(runPnpm).toHaveBeenCalledTimes(2)
  })

  it('TTL到期重读，失败不会卡住元数据队列，缓存副本不被调用方修改', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const run = vi
      .fn()
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'failure' })
      .mockResolvedValue(okRun('["1.0.0"]'))
    const installer = createRuntimeInstaller({
      runtimesDir: tmpDir(),
      cacheDir: tmpDir(),
      run,
      metadataTtlMs: 50
    })
    try {
      await expect(installer.listAvailableVersions()).rejects.toThrow('failure')
      const versions = await installer.listAvailableVersions()
      versions.push('9.0.0')
      expect(await installer.listAvailableVersions()).toEqual(['1.0.0'])
      expect(run).toHaveBeenCalledTimes(2)
      now.mockReturnValue(1051)
      await installer.listAvailableVersions()
      expect(run).toHaveBeenCalledTimes(3)
    } finally {
      now.mockRestore()
    }
  })

  it('dispose取消在飞安装和排队安装，未开始的版本无目录', async () => {
    const runtimesDir = tmpDir()
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const runPnpm = vi.fn(
      async (_pnpm: PnpmInvocation, _args: string[], options: { signal?: AbortSignal }) => {
        started()
        await new Promise<void>((_resolve, reject) =>
          options.signal?.addEventListener('abort', () => reject(new Error('已取消')), {
            once: true
          })
        )
        return okRun('')
      }
    )
    const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), runPnpm })
    const first = installer.install('1.0.0')
    const second = installer.install('2.0.0')
    const outcomes = Promise.allSettled([first, second])
    await ready
    installer.dispose()
    expect((await outcomes).every((value) => value.status === 'rejected')).toBe(true)
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
    await expect(stat(runtimeDirFor(runtimesDir, '2.0.0'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(installer.listAvailableVersions()).rejects.toThrow('取消')
    await expect(installer.ensureInstalled('1.0.0')).rejects.toThrow('取消')
  })
})

const ignoredWithoutEvent = (): CommandResult => ({
  code: 1,
  stdout: '',
  stderr: JSON.stringify({
    name: 'pnpm',
    level: 'error',
    code: 'ERR_PNPM_IGNORED_BUILDS',
    message: 'Ignored build scripts: untrusted-message-name@9.0.0'
  })
})

describe('native 安装拒绝后的安全恢复', () => {
  it('第二次add临时抛错保留旧proof，第三次仍可确认并rebuild', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir()
    let adds = 0
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      if (args[0] === 'rebuild') return okRun(buildCompleted('esbuild'))
      if (++adds === 1) {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      }
      if (adds === 2) throw new Error('temporary native failure')
      return ignoredWithoutEvent()
    })
    const options = { runtimesDir, cacheDir, runPnpm }
    const first = createRuntimeInstaller({ ...options, confirmBuildScripts: async () => false })
    await expect(first.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
    const proof = (await readInstallingMarker(runtimesDir, '1.0.0'))?.recovery
    const confirmBuildScripts = vi.fn(async () => true)
    const restarted = createRuntimeInstaller({ ...options, confirmBuildScripts })
    await expect(restarted.install('1.0.0')).rejects.toThrow('temporary native failure')
    expect((await readInstallingMarker(runtimesDir, '1.0.0'))?.recovery).toEqual(proof)
    await restarted.install('1.0.0')
    expect(confirmBuildScripts).toHaveBeenCalledTimes(1)
    expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', ['esbuild@1.0.0'])
    expect(runPnpm.mock.calls.map(([, args]) => args[0])).toEqual(['add', 'add', 'add', 'rebuild'])
  })

  it('切源清空旧grant后暂时失败，下次无event仍只重新确认旧候选', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir()
    let registry = 'https://source-a.example/',
      adds = 0
    const seenMaps: unknown[] = []
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      if (args[0] === 'rebuild') return okRun(buildCompleted('esbuild'))
      seenMaps.push(
        JSON.parse(
          args
            .find((arg) => arg.startsWith('--config.allow-builds='))!
            .slice('--config.allow-builds='.length)
        )
      )
      if (++adds === 1) {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      }
      if (adds === 2) throw new Error('transient source change failure')
      return ignoredWithoutEvent()
    })
    const confirmBuildScripts = vi.fn(async () => true)
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      getRegistry: () => registry,
      confirmBuildScripts
    })
    await installer.install('1.0.0')
    registry = 'https://source-b.example/'
    await expect(installer.install('1.0.0')).rejects.toThrow('transient source change failure')
    expect(
      JSON.parse(
        await readFile(join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'), 'utf8')
      ).allowBuilds
    ).toEqual({})
    await installer.install('1.0.0')
    expect(seenMaps).toEqual([{}, {}, {}])
    expect(confirmBuildScripts).toHaveBeenCalledTimes(2)
    expect(confirmBuildScripts).toHaveBeenLastCalledWith('1.0.0', ['esbuild@1.0.0'])
    expect(runPnpm.mock.calls.map(([, args]) => args[0])).toEqual([
      'add',
      'rebuild',
      'add',
      'add',
      'rebuild'
    ])
  })

  it.each(['pnpm@12.26.0', 'pnpm@12.29.0', 'pnpm@12.30.1'])(
    '重建 installer 后从 %s 的元数据恢复精确名单，再批准 rebuild',
    async (packageManager) => {
      const runtimesDir = tmpDir(),
        cacheDir = tmpDir()
      let adds = 0
      const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
        if (args[0] === 'rebuild') return okRun(buildCompleted('esbuild'))
        if (++adds === 1) {
          await fakeNativePendingState(
            runtimesDir,
            cacheDir,
            '1.0.0',
            undefined,
            {},
            packageManager
          )
          return ignoredBuilds(['esbuild@1.0.0'], 1)
        }
        return ignoredWithoutEvent()
      })
      const options = { runtimesDir, cacheDir, runPnpm, registry: 'https://registry.example/' }
      const first = createRuntimeInstaller({ ...options, confirmBuildScripts: async () => false })
      await expect(first.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
      const proof = (await readInstallingMarker(runtimesDir, '1.0.0'))?.recovery
      expect(proof).toMatchObject({ schema: 1, root: runtimeDirFor(runtimesDir, '1.0.0') })
      first.dispose()
      const confirmBuildScripts = vi.fn(async () => true)
      const restarted = createRuntimeInstaller({ ...options, confirmBuildScripts })
      await restarted.install('1.0.0')
      expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', ['esbuild@1.0.0'])
      expect(runPnpm.mock.calls.map(([, args]) => args[0])).toEqual(['add', 'add', 'rebuild'])
      expect(await restarted.hasIncompleteInstall('1.0.0')).toBe(false)
    }
  )

  it.each([
    'marker-root',
    'marker-registry',
    'marker-lock',
    'marker-modules',
    'marker-schema',
    'marker-version',
    'metadata-manager',
    'metadata-ids',
    'lockfile',
    'registry',
    'target'
  ])('恢复拒绝变化或篡改：%s', async (mutation) => {
    let runtimesDir = tmpDir()
    const cacheDir = tmpDir()
    let registry = 'https://registry-a.example/'
    const originalRoot = runtimesDir
    const first = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      getRegistry: () => registry,
      runPnpm: async () => {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      },
      confirmBuildScripts: async () => false
    })
    await expect(first.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
    first.dispose()
    const dir = runtimeDirFor(runtimesDir, '1.0.0'),
      markerPath = join(dir, 'installing.json')
    const marker = JSON.parse(await readFile(markerPath, 'utf8'))
    if (mutation === 'marker-root') marker.recovery.root = tmpDir()
    if (mutation === 'marker-registry') marker.recovery.registryHash = 'f'.repeat(64)
    if (mutation === 'marker-lock') marker.recovery.lockfileHash = 'f'.repeat(64)
    if (mutation === 'marker-modules') marker.recovery.modulesHash = 'f'.repeat(64)
    if (mutation === 'marker-schema') marker.recovery.schema = 2
    if (mutation === 'marker-version') marker.version = '2.0.0'
    await writeFile(markerPath, JSON.stringify(marker, null, 2))
    if (mutation.startsWith('metadata-')) {
      const path = join(dir, 'node_modules/.modules.yaml')
      const metadata = JSON.parse(await readFile(path, 'utf8'))
      if (mutation === 'metadata-manager') metadata.packageManager = 'pnpm@10.34.9'
      else metadata.ignoredBuilds = ['esbuild@2.0.0']
      await writeFile(path, JSON.stringify(metadata, null, 2))
    }
    if (mutation === 'lockfile')
      await writeFile(
        join(dir, 'pnpm-lock.yaml'),
        (await readFile(join(dir, 'pnpm-lock.yaml'), 'utf8')) + '# changed\n'
      )
    if (mutation === 'registry') registry = 'https://registry-b.example/'
    if (mutation === 'target') {
      runtimesDir = tmpDir()
      await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
      await writeFile(
        join(runtimeDirFor(runtimesDir, '1.0.0'), 'installing.json'),
        await readFile(markerPath, 'utf8')
      )
      await writeFile(
        join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'),
        JSON.stringify({ packages: ['.'], allowBuilds: {} })
      )
      expect(runtimesDir).not.toBe(originalRoot)
    }
    const confirmBuildScripts = vi.fn(async () => true)
    const runPnpm = vi.fn(async () => ignoredWithoutEvent())
    const restarted = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      getRegistry: () => registry,
      runPnpm,
      confirmBuildScripts
    })
    await expect(restarted.install('1.0.0')).rejects.toThrow('无法安全恢复')
    expect(confirmBuildScripts).not.toHaveBeenCalled()
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(await restarted.hasIncompleteInstall('1.0.0')).toBe(true)
  })

  it('旧marker没有绑定证据时不能从error.message授权，新的真实事件仍可确认', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir(),
      dir = runtimeDirFor(runtimesDir, '1.0.0')
    await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
    await writeFile(join(dir, 'installing.json'), JSON.stringify({ version: '1.0.0', pid: 42 }))
    const confirmBuildScripts = vi.fn(async () => true)
    const noEvent = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm: async () => ignoredWithoutEvent(),
      confirmBuildScripts
    })
    await expect(noEvent.install('1.0.0')).rejects.toThrow('无法安全恢复')
    expect(confirmBuildScripts).not.toHaveBeenCalled()
    const fresh = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      confirmBuildScripts,
      runPnpm: async (_pnpm, args) =>
        args[0] === 'add' ? ignoredBuilds(['esbuild@1.0.0'], 1) : okRun(buildCompleted('esbuild'))
    })
    await fresh.install('1.0.0')
    expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', ['esbuild@1.0.0'])
  })

  it.each(['lockfile', 'release-age'] as const)(
    '确认期间安装状态变化不保存授权或执行 rebuild：%s',
    async (changed) => {
      const runtimesDir = tmpDir(),
        cacheDir = tmpDir()
      const runPnpm = vi.fn(async () => {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      })
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir,
        runPnpm,
        confirmBuildScripts: async () => {
          const dir = runtimeDirFor(runtimesDir, '1.0.0')
          const policy = JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'))
          const path = changed === 'lockfile' ? 'pnpm-lock.yaml' : Object.keys(policy.include)[0]!
          await writeFile(join(dir, path), 'changed')
          return true
        }
      })
      await expect(installer.install('1.0.0')).rejects.toThrow(
        changed === 'lockfile' ? '无法安全恢复' : 'workspace 配置已改变'
      )
      expect(runPnpm).toHaveBeenCalledTimes(1)
      expect(
        JSON.parse(
          await readFile(join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'), 'utf8')
        ).allowBuilds
      ).toEqual({})
    }
  )

  it('入口存在但installed package identity错误仍拒绝完成', async () => {
    const runtimesDir = tmpDir()
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      runPnpm: async () => {
        const entry = await fakeInstallArtifacts(runtimesDir, '1.0.0')
        await writeFile(
          join(dirname(dirname(entry)), 'package.json'),
          JSON.stringify({ name: '@deepseek-ai/dsh', version: '2.0.0' })
        )
        return okRun('')
      }
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('包身份与目标版本不一致')
    expect(await installer.isInstalled('1.0.0')).toBe(false)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
  })
})

describe('effective-registry 绑定', () => {
  it('undefined跟随系统base变更后不能复用旧恢复候选', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir()
    let systemRegistry = 'https://registry-system-a.example/'
    let adds = 0
    const run = vi.fn(async (_command: string, args: string[]) => {
      expect(args.slice(0, 4)).toEqual(['config', 'get', 'registries', '--json'])
      expect(args).toEqual(
        expect.arrayContaining(['--ignore-workspace', '--config.ignore-pnpmfile=true'])
      )
      return okRun(JSON.stringify(fixtureRegistries(systemRegistry)))
    })
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      if (args[0] === 'rebuild') return okRun(buildCompleted('esbuild'))
      if (++adds === 1) {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      }
      return ignoredWithoutEvent()
    })
    const options = { runtimesDir, cacheDir, registry: undefined, run, runPnpm }
    const first = createRuntimeInstaller({ ...options, confirmBuildScripts: async () => false })
    await expect(first.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
    first.dispose()
    systemRegistry = 'https://registry-system-b.example/'
    const confirmBuildScripts = vi.fn(async () => true)
    const restarted = createRuntimeInstaller({ ...options, confirmBuildScripts })
    await expect(restarted.install('1.0.0')).rejects.toThrow('无法安全恢复')
    expect(confirmBuildScripts).not.toHaveBeenCalled()
    expect(runPnpm).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('审批期间系统base变化拒绝，add/rebuild显式pin并保留auth/proxy', async () => {
    for (const changed of [false, true]) {
      const runtimesDir = tmpDir(),
        cacheDir = tmpDir()
      let systemRegistry = 'https://registry-system.example/'
      const env = {
        HOME: process.env.HOME,
        NPM_TOKEN: 'fixture-auth',
        HTTPS_PROXY: 'http://fixture.proxy'
      }
      const run = vi.fn(
        async (_command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
          expect(args.slice(0, 4)).toEqual(['config', 'get', 'registries', '--json'])
          expect(options?.env).toMatchObject(env)
          return okRun(JSON.stringify(fixtureRegistries(systemRegistry)))
        }
      )
      const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
        if (args[0] === 'rebuild') {
          expect(args).toContain('--config.registry=https://registry-system.example/')
          return okRun(buildCompleted('esbuild'))
        }
        expect(args).toEqual(
          expect.arrayContaining(['--registry', 'https://registry-system.example/'])
        )
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      })
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir,
        registry: undefined,
        run,
        runPnpm,
        resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [], env }),
        confirmBuildScripts: async () => {
          if (changed) systemRegistry = 'https://registry-other.example/'
          return true
        }
      })
      if (changed) {
        await expect(installer.install('1.0.0')).rejects.toThrow('无法安全恢复')
        expect(runPnpm).toHaveBeenCalledTimes(1)
      } else {
        await installer.install('1.0.0')
        expect(runPnpm).toHaveBeenCalledTimes(2)
      }
      expect(run).toHaveBeenCalledTimes(2)
    }
  })

  it.each([
    { code: 1, stdout: '', stderr: 'npmToken=fixture-secret' },
    okRun('{"auth":"fixture-secret"}'),
    okRun('"invalid-registry?password=fixture-secret"')
  ])('配置投影失败不回显secret %#', async (result) => {
    const runtimesDir = tmpDir()
    await fakeInstallArtifacts(runtimesDir, '1.0.0')
    const runPnpm = vi.fn(async () => okRun(''))
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir: tmpDir(),
      registry: undefined,
      run: async () => result,
      runPnpm
    })
    const message = await installer.install('1.0.0').then(
      () => 'unexpected-success',
      (error: Error) => error.message
    )
    expect(message).toContain('无法安全恢复')
    expect(message).not.toContain('fixture-secret')
    expect(runPnpm).not.toHaveBeenCalled()
  })
})

describe('完整 routing 与持久 grant provenance', () => {
  it.each(['base', 'scope'])('同exact依赖切换%s后，旧grant不传add而再次确认', async (changed) => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir()
    let base = 'https://base-a.example/',
      scope = 'https://scope-a.example/',
      adds = 0
    const maps: unknown[] = [],
      scopePins: string[] = []
    const run: CommandRunner = async (_command, args) => {
      expect(args.slice(0, 4)).toEqual(['config', 'get', 'registries', '--json'])
      expect(args).toContain(`--config.registry=${base}`)
      return okRun(JSON.stringify(fixtureRegistries(base, { '@deepseek-ai': scope })))
    }
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      expect(args).toContain('--config.loglevel=info')
      expect(args).toContain(`--config.@deepseek-ai:registry=${scope}`)
      if (args[0] === 'rebuild') return okRun(buildCompleted('esbuild'))
      maps.push(
        JSON.parse(
          args
            .find((arg) => arg.startsWith('--config.allow-builds='))!
            .slice('--config.allow-builds='.length)
        )
      )
      scopePins.push(args.find((arg) => arg.startsWith('--config.@deepseek-ai:registry='))!)
      if (++adds === 1) {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      }
      return ignoredWithoutEvent()
    })
    const confirmBuildScripts = vi.fn(async () => true)
    const installer = runtimeInstallerFactory({
      runtimesDir,
      cacheDir,
      run,
      runPnpm,
      getRegistry: () => base,
      confirmBuildScripts,
      resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
    })
    await installer.install('1.0.0')
    const path = join(runtimeDirFor(runtimesDir, '1.0.0'), 'build-approval.json')
    const oldProof = JSON.parse(await readFile(path, 'utf8'))
    if (changed === 'base') base = 'https://base-b.example/'
    else scope = 'https://scope-b.example/'
    await installer.install('1.0.0')
    expect(maps).toEqual([{}, {}])
    expect(confirmBuildScripts).toHaveBeenCalledTimes(2)
    expect(confirmBuildScripts).toHaveBeenLastCalledWith('1.0.0', ['esbuild@1.0.0'])
    expect(scopePins).toHaveLength(2)
    const raw = await readFile(path, 'utf8'),
      proof = JSON.parse(raw)
    expect(proof.registryHash).not.toBe(oldProof.registryHash)
    expect(proof.identities).toEqual(['esbuild@1.0.0'])
    expect(raw).not.toContain('https://')
    expect(raw).not.toContain('fixture-auth')
  })

  it('同source合法grant可复用，built-cache切源时保持空grant不人为rebuild', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir()
    let source = 'https://source-a.example/',
      adds = 0
    const maps: unknown[] = []
    const ageFiles: string[] = []
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      if (args[0] === 'rebuild') return okRun(buildCompleted('esbuild'))
      const dir = runtimeDirFor(runtimesDir, '1.0.0')
      const policy = JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8'))
      const ageFile = join(dir, Object.keys(policy.include)[0]!)
      ageFiles.push(ageFile)
      maps.push(
        JSON.parse(
          args
            .find((arg) => arg.startsWith('--config.allow-builds='))!
            .slice('--config.allow-builds='.length)
        )
      )
      if (++adds === 1) {
        await writeFile(ageFile, 'minimumReleaseAgeExclude:\n  - esbuild@1.0.0\n')
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
        return ignoredBuilds(['esbuild@1.0.0'], 1)
      }
      return okRun('')
    })
    const confirmBuildScripts = vi.fn(async () => true)
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      getRegistry: () => source,
      confirmBuildScripts
    })
    await installer.install('1.0.0')
    await installer.install('1.0.0')
    source = 'https://source-b.example/'
    await installer.install('1.0.0')
    expect(maps).toEqual([{}, { 'esbuild@1.0.0': true }, {}])
    expect(ageFiles[1]).toBe(ageFiles[0])
    expect(ageFiles[2]).not.toBe(ageFiles[0])
    expect(await readFile(ageFiles[0]!, 'utf8')).toContain('esbuild@1.0.0')
    expect(await readFile(ageFiles[2]!, 'utf8')).toBe('')
    expect(confirmBuildScripts).toHaveBeenCalledTimes(1)
    expect(runPnpm.mock.calls.map(([, args]) => args[0])).toEqual(['add', 'rebuild', 'add', 'add'])
    expect(
      JSON.parse(
        await readFile(join(runtimeDirFor(runtimesDir, '1.0.0'), 'pnpm-workspace.yaml'), 'utf8')
      ).allowBuilds
    ).toEqual({})
  })

  it('缺少provenance的旧grant仅是当前native验证后待确认候选', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir(),
      dir = runtimeDirFor(runtimesDir, '1.0.0')
    await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      JSON.stringify({ packages: ['.'], allowBuilds: { 'esbuild@1.0.0': true } })
    )
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      expect(args).toContain('--config.allow-builds={}')
      return ignoredWithoutEvent()
    })
    const confirmBuildScripts = vi.fn(async () => false)
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      confirmBuildScripts
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('构建脚本未获批准')
    expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', ['esbuild@1.0.0'])
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(
      JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8')).allowBuilds
    ).toEqual({})
  })

  it.each(['invalid', 'symlink', 'hardlink', 'oversized', 'directory'])(
    'approval-proof故障%s不执行任何私有命令',
    async (kind) => {
      const runtimesDir = tmpDir(),
        dir = runtimeDirFor(runtimesDir, '1.0.0'),
        outside = tmpDir()
      await mkdir(dir, { recursive: true })
      await mkdir(outside, { recursive: true })
      const path = join(dir, 'build-approval.json'),
        protectedFile = join(outside, 'protected.json')
      await writeFile(protectedFile, '{"safe":true}')
      if (kind === 'symlink') await symlink(protectedFile, path)
      else if (kind === 'hardlink') await link(protectedFile, path)
      else if (kind === 'directory') await mkdir(path)
      else await writeFile(path, kind === 'oversized' ? 'x'.repeat(262145) : '{"bad":')
      const runPnpm = vi.fn(async () => okRun(''))
      const installer = createRuntimeInstaller({ runtimesDir, cacheDir: tmpDir(), runPnpm })
      await expect(installer.install('1.0.0')).rejects.toThrow()
      expect(runPnpm).not.toHaveBeenCalled()
      expect(await readFile(protectedFile, 'utf8')).toBe('{"safe":true}')
    }
  )

  it('批准时proof变为目录，事务失败不写grant或执行rebuild', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir(),
      dir = runtimeDirFor(runtimesDir, '1.0.0')
    const runPnpm = vi.fn(async () => {
      await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0')
      return ignoredBuilds(['esbuild@1.0.0'], 1)
    })
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      confirmBuildScripts: async () => {
        await mkdir(join(dir, 'build-approval.json'))
        return true
      }
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('无法安全恢复')
    expect(runPnpm).toHaveBeenCalledTimes(1)
    expect(
      JSON.parse(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8')).allowBuilds
    ).toEqual({})
  })

  it.each(['prefix', 'metadata', 'duplicate-scope'])(
    '不支持的routing %s明确拒绝，不丢字段假装pin',
    async (kind) => {
      const routes = fixtureRegistries('https://base.example/', {
        '@deepseek-ai': 'https://scope.example/'
      }) as Record<string, Record<string, unknown>>
      if (kind === 'prefix') routes['https://custom.example/'] = { prefix: 'corp' }
      if (kind === 'metadata') routes['https://scope.example/']!.serverType = 'custom'
      if (kind === 'duplicate-scope')
        routes['https://duplicate.example/'] = { scopes: ['@deepseek-ai'] }
      const runPnpm = vi.fn(async () => okRun(''))
      const installer = runtimeInstallerFactory({
        runtimesDir: tmpDir(),
        cacheDir: tmpDir(),
        registry: 'https://base.example/',
        run: async () => okRun(JSON.stringify(routes)),
        runPnpm,
        resolvePnpm: async () => ({ command: '/fake/pnpm', prefixArgs: [] })
      })
      await expect(installer.install('1.0.0')).rejects.toThrow('无法安全恢复')
      expect(runPnpm).not.toHaveBeenCalled()
    }
  )
})

describe('peer与hashed目录的native证据', () => {
  it.each(['valid', 'wrong-peer', 'wrong-long-version', 'outside-wd', 'malformed-peer'])(
    'physical owner与full depPath验证：%s',
    async (mode) => {
      const runtimesDir = tmpDir(),
        cacheDir = tmpDir(),
        dir = runtimeDirFor(runtimesDir, '1.0.0')
      const peerId = 'native-peer@1.0.0',
        longName = 'native-long-' + 'a'.repeat(130),
        longId = `${longName}@1.0.0`
      const pending = [longId, peerId]
      const folders = {
        [peerId]: 'native-peer@1.0.0_peer-anchor@1.0.0',
        [longId]: 'native-long-' + 'a'.repeat(83) + '_6ea6ddbd3484c3850adc14d434b1966f'
      }
      const confirmBuildScripts = vi.fn(async () => true)
      let peerRoot = '',
        longRoot = '',
        anchorRoot = ''
      const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
        if (args[0] === 'add') {
          await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0', pending, folders)
          peerRoot = buildRoots.get(peerId)!
          longRoot = buildRoots.get(longId)!
          await writeFile(
            join(peerRoot, 'package.json'),
            JSON.stringify({
              name: 'native-peer',
              version: '1.0.0',
              scripts: { install: 'node fixture.cjs', postinstall: 'node fixture.cjs' },
              peerDependencies: { 'peer-anchor': '1.0.0' }
            })
          )
          anchorRoot = await fakeBuildArtifact(dir, 'peer-anchor@1.0.0')
          await writeFile(
            join(anchorRoot, 'package.json'),
            JSON.stringify({ name: 'peer-anchor', version: '1.0.0' })
          )
          await symlink(
            anchorRoot,
            join(dirname(peerRoot), 'peer-anchor'),
            process.platform === 'win32' ? 'junction' : 'dir'
          )
          // Dependency links in other virtual owners must not count as forty peer candidates.
          for (let index = 0; index < 40; index++) {
            const modules = join(
              dir,
              'node_modules',
              '.pnpm',
              `other-owner-${index}`,
              'node_modules'
            )
            await mkdir(modules, { recursive: true })
            await symlink(
              peerRoot,
              join(modules, 'native-peer'),
              process.platform === 'win32' ? 'junction' : 'dir'
            )
          }
          await fakeBuildArtifact(dir, `${longName}@2.0.0`, 'other-version')
          const lockPath = join(dir, 'pnpm-lock.yaml')
          await writeFile(
            lockPath,
            (await readFile(lockPath, 'utf8')).replace(
              'snapshots:\n',
              `  'peer-anchor@1.0.0':\n    resolution: {integrity: fixture}\nsnapshots:\n  'native-peer@1.0.0(peer-anchor@1.0.0)': {}\n  '${longId}': {}\n`
            )
          )
          return ignoredBuilds(pending, 1)
        }
        if (mode === 'wrong-peer')
          await writeFile(
            join(anchorRoot, 'package.json'),
            JSON.stringify({ name: 'peer-anchor', version: '2.0.0' })
          )
        let longWd = longRoot
        if (mode === 'outside-wd') {
          const outside = tmpDir()
          await mkdir(outside, { recursive: true })
          await writeFile(
            join(outside, 'package.json'),
            JSON.stringify({
              name: longName,
              version: '1.0.0',
              scripts: { install: 'node fixture.cjs' }
            })
          )
          longWd = outside
        }
        const peerPath =
          mode === 'malformed-peer'
            ? 'native-peer@1.0.0(peer-anchor@file:../escape)'
            : 'native-peer@1.0.0(peer-anchor@1.0.0)'
        return okRun(
          [
            JSON.stringify({
              name: 'pnpm:lifecycle',
              depPath: peerPath,
              wd: peerRoot,
              stage: 'install',
              exitCode: 0
            }),
            JSON.stringify({
              name: 'pnpm:lifecycle',
              depPath: `${longName}@${mode === 'wrong-long-version' ? '2.0.0' : '1.0.0'}`,
              wd: longWd,
              stage: 'install',
              exitCode: 0
            })
          ].join('\n')
        )
      })
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir,
        runPnpm,
        confirmBuildScripts
      })
      if (mode === 'valid')
        await expect(installer.install('1.0.0')).resolves.toMatchObject({ version: '1.0.0' })
      else await expect(installer.install('1.0.0')).rejects.toThrow('无法确认依赖构建完成')
      expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', pending)
      expect(runPnpm).toHaveBeenCalledTimes(2)
      expect(await installer.hasIncompleteInstall('1.0.0')).toBe(mode !== 'valid')
    }
  )

  it('根包声明的必需直接 peer 未出现在上下文中仍拒绝', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir(),
      dir = runtimeDirFor(runtimesDir, '1.0.0'),
      identity = 'native-peer@1.0.0',
      depPath = 'native-peer@1.0.0(peer-anchor@1.0.0)'
    const confirmBuildScripts = vi.fn(async () => true)
    let peerRoot = ''
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      if (args[0] === 'add') {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0', [identity], {
          [identity]: 'native-peer@1.0.0_peer-anchor@1.0.0'
        })
        peerRoot = buildRoots.get(identity)!
        const anchorRoot = await fakeBuildArtifact(dir, 'peer-anchor@1.0.0')
        await symlink(
          anchorRoot,
          join(dirname(peerRoot), 'peer-anchor'),
          process.platform === 'win32' ? 'junction' : 'dir'
        )
        const manifest = JSON.parse(await readFile(join(peerRoot, 'package.json'), 'utf8'))
        manifest.peerDependencies = { 'peer-anchor': '1.0.0', 'missing-peer': '1.0.0' }
        await writeFile(join(peerRoot, 'package.json'), JSON.stringify(manifest))
        const lockPath = join(dir, 'pnpm-lock.yaml')
        await writeFile(
          lockPath,
          (await readFile(lockPath, 'utf8')).replace(
            'snapshots:\n',
            `snapshots:\n  '${depPath}': {}\n`
          )
        )
        return ignoredBuilds([identity], 1)
      }
      return okRun(
        JSON.stringify({
          name: 'pnpm:lifecycle',
          depPath,
          wd: peerRoot,
          stage: 'install',
          exitCode: 0
        })
      )
    })
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      confirmBuildScripts
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('无法确认依赖构建完成')
    expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', [identity])
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(true)
  })

  it('平铺的传递 peer 不作为直属链接，声明的直接 peer 全部核验后完成安装', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir(),
      dir = runtimeDirFor(runtimesDir, '1.0.0')
    const cordisName = '@deepseek-ai/cordis',
      errorName = '@deepseek-ai/dsh-error',
      proxyName = '@deepseek-ai/dsh-http-proxy',
      subprocessName = '@deepseek-ai/dsh-subprocess',
      timeoutName = '@deepseek-ai/dsh-timeout',
      localName = '@deepseek-ai/dsh-subprocess-local'
    const cordis = `${cordisName}@4.2.1`
    const error = `${errorName}@0.3.0-rc.5(${cordis})`
    const proxy = `${proxyName}@0.3.0-rc.5(${cordis})`
    const subprocess = `${subprocessName}@0.3.0-rc.5(${cordis})(${error})(${proxy})`
    const timeout = `${timeoutName}@0.3.0-rc.5(${cordis})`
    const localId = `${localName}@0.3.0-rc.5`
    const depPath = `${localId}(${cordis})(${error})(${subprocess})(${timeout})`
    const confirmBuildScripts = vi.fn(async () => true)
    let localRoot = ''
    const linkPeer = async (
      ownerRoot: string,
      ownerName: string,
      peerName: string,
      target: string
    ): Promise<void> => {
      let modules = ownerRoot
      for (let index = 0; index < ownerName.split('/').length; index++) modules = dirname(modules)
      await symlink(
        target,
        join(modules, peerName),
        process.platform === 'win32' ? 'junction' : 'dir'
      )
    }
    const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
      if (args[0] === 'add') {
        await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0', [localId], {
          [localId]: '@deepseek-ai+dsh-subprocess_fb6efa763d5ec3b23964452784e46625'
        })
        localRoot = buildRoots.get(localId)!
        await writeFile(
          join(localRoot, 'package.json'),
          JSON.stringify({
            name: localName,
            version: '0.3.0-rc.5',
            scripts: { postinstall: 'node scripts/ensure-spawn-helper.mjs' },
            peerDependencies: {
              [cordisName]: '~4.2.1',
              [subprocessName]: '0.3.0-rc.5',
              [timeoutName]: '0.3.0-rc.5'
            }
          })
        )
        const cordisRoot = await fakeBuildArtifact(dir, cordis, undefined, {
          peerDependencies: { '@deepseek-ai/cordis-plugin-include': '~1.2.1' },
          peerDependenciesMeta: { '@deepseek-ai/cordis-plugin-include': { optional: true } }
        })
        const errorRoot = await fakeBuildArtifact(dir, `${errorName}@0.3.0-rc.5`, undefined, {
          peerDependencies: { [cordisName]: '~4.2.1' }
        })
        const proxyRoot = await fakeBuildArtifact(dir, `${proxyName}@0.3.0-rc.5`, undefined, {
          peerDependencies: { [cordisName]: '~4.2.1' }
        })
        const subprocessRoot = await fakeBuildArtifact(
          dir,
          `${subprocessName}@0.3.0-rc.5`,
          undefined,
          {
            peerDependencies: {
              [cordisName]: '~4.2.1',
              [errorName]: '0.3.0-rc.5',
              [proxyName]: '0.3.0-rc.5'
            }
          }
        )
        const timeoutRoot = await fakeBuildArtifact(dir, `${timeoutName}@0.3.0-rc.5`, undefined, {
          peerDependencies: { [cordisName]: '~4.2.1' }
        })
        await linkPeer(localRoot, localName, cordisName, cordisRoot)
        await linkPeer(localRoot, localName, subprocessName, subprocessRoot)
        await linkPeer(localRoot, localName, timeoutName, timeoutRoot)
        await linkPeer(subprocessRoot, subprocessName, cordisName, cordisRoot)
        await linkPeer(subprocessRoot, subprocessName, errorName, errorRoot)
        await linkPeer(subprocessRoot, subprocessName, proxyName, proxyRoot)
        await linkPeer(errorRoot, errorName, cordisName, cordisRoot)
        await linkPeer(proxyRoot, proxyName, cordisName, cordisRoot)
        await linkPeer(timeoutRoot, timeoutName, cordisName, cordisRoot)
        const lockPath = join(dir, 'pnpm-lock.yaml')
        await writeFile(
          lockPath,
          (await readFile(lockPath, 'utf8')).replace(
            'snapshots:\n',
            `snapshots:\n  '${depPath}': {}\n`
          )
        )
        return ignoredBuilds([localId], 1)
      }
      return okRun(
        JSON.stringify({
          name: 'pnpm:lifecycle',
          depPath,
          wd: localRoot,
          stage: 'postinstall',
          exitCode: 0
        })
      )
    })
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      confirmBuildScripts
    })
    await expect(installer.install('1.0.0')).resolves.toMatchObject({ version: '1.0.0' })
    expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', [localId])
    expect(runPnpm).toHaveBeenCalledTimes(2)
    expect(await installer.hasIncompleteInstall('1.0.0')).toBe(false)
  })

  it.each(['deduplicated', 'nested-missing', 'wrong-nested-link'])(
    '嵌套节点的必需直接 peer 在整个上下文中核验：%s',
    async (mode) => {
      const runtimesDir = tmpDir(),
        cacheDir = tmpDir(),
        dir = runtimeDirFor(runtimesDir, '1.0.0')
      const identity = 'native-peer@1.0.0',
        midIdentity = 'mid-peer@1.0.0',
        leafIdentity = 'leaf@1.0.0'
      const depPath =
        mode === 'nested-missing'
          ? `${identity}(${midIdentity})`
          : `${identity}(${midIdentity})(${leafIdentity})`
      const confirmBuildScripts = vi.fn(async () => true)
      let peerRoot = '',
        leafRoot = ''
      const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
        if (args[0] === 'add') {
          await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0', [identity], {
            [identity]: 'native-peer@1.0.0_mid-peer@1.0.0'
          })
          peerRoot = buildRoots.get(identity)!
          const midRoot = await fakeBuildArtifact(dir, midIdentity, 'mid-peer@1.0.0_leaf@1.0.0', {
            peerDependencies: { leaf: '1.0.0' }
          })
          leafRoot = await fakeBuildArtifact(dir, leafIdentity)
          await writeFile(
            join(peerRoot, 'package.json'),
            JSON.stringify({
              name: 'native-peer',
              version: '1.0.0',
              scripts: { install: 'node fixture.cjs', postinstall: 'node fixture.cjs' },
              peerDependencies: { 'mid-peer': '1.0.0' }
            })
          )
          const linkType = process.platform === 'win32' ? 'junction' : 'dir'
          await symlink(midRoot, join(dirname(peerRoot), 'mid-peer'), linkType)
          await symlink(leafRoot, join(dirname(midRoot), 'leaf'), linkType)
          const lockPath = join(dir, 'pnpm-lock.yaml')
          await writeFile(
            lockPath,
            (await readFile(lockPath, 'utf8')).replace(
              'snapshots:\n',
              `snapshots:\n  '${depPath}': {}\n`
            )
          )
          return ignoredBuilds([identity], 1)
        }
        if (mode === 'wrong-nested-link')
          await writeFile(
            join(leafRoot, 'package.json'),
            JSON.stringify({ name: 'leaf', version: '2.0.0' })
          )
        return okRun(
          JSON.stringify({
            name: 'pnpm:lifecycle',
            depPath,
            wd: peerRoot,
            stage: 'postinstall',
            exitCode: 0
          })
        )
      })
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir,
        runPnpm,
        confirmBuildScripts
      })
      if (mode === 'deduplicated')
        await expect(installer.install('1.0.0')).resolves.toMatchObject({ version: '1.0.0' })
      else await expect(installer.install('1.0.0')).rejects.toThrow('无法确认依赖构建完成')
      expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', [identity])
      expect(runPnpm).toHaveBeenCalledTimes(2)
      expect(await installer.hasIncompleteInstall('1.0.0')).toBe(mode !== 'deduplicated')
    }
  )

  it.each(['absent', 'matched', 'mismatched'])(
    'optional peer 缺失放行、存在时仍核验物理身份：%s',
    async (mode) => {
      const runtimesDir = tmpDir(),
        cacheDir = tmpDir(),
        dir = runtimeDirFor(runtimesDir, '1.0.0')
      const identity = 'native-peer@1.0.0',
        optionalIdentity = 'optional-peer@1.0.0'
      const depPath = mode === 'absent' ? identity : `${identity}(${optionalIdentity})`
      const confirmBuildScripts = vi.fn(async () => true)
      let peerRoot = '',
        optionalRoot = ''
      const runPnpm = vi.fn(async (_pnpm: PnpmInvocation, args: string[]) => {
        if (args[0] === 'add') {
          await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0', [identity], {
            [identity]:
              mode === 'absent' ? 'native-peer@1.0.0' : 'native-peer@1.0.0_optional-peer@1.0.0'
          })
          peerRoot = buildRoots.get(identity)!
          await writeFile(
            join(peerRoot, 'package.json'),
            JSON.stringify({
              name: 'native-peer',
              version: '1.0.0',
              scripts: { install: 'node fixture.cjs', postinstall: 'node fixture.cjs' },
              peerDependencies: { 'optional-peer': '1.0.0' },
              peerDependenciesMeta: { 'optional-peer': { optional: true } }
            })
          )
          if (mode !== 'absent') {
            optionalRoot = await fakeBuildArtifact(dir, optionalIdentity)
            await symlink(
              optionalRoot,
              join(dirname(peerRoot), 'optional-peer'),
              process.platform === 'win32' ? 'junction' : 'dir'
            )
          }
          const lockPath = join(dir, 'pnpm-lock.yaml')
          await writeFile(
            lockPath,
            (await readFile(lockPath, 'utf8')).replace(
              'snapshots:\n',
              `snapshots:\n  '${depPath}': {}\n`
            )
          )
          return ignoredBuilds([identity], 1)
        }
        if (mode === 'mismatched')
          await writeFile(
            join(optionalRoot, 'package.json'),
            JSON.stringify({ name: 'optional-peer', version: '2.0.0' })
          )
        return okRun(
          JSON.stringify({
            name: 'pnpm:lifecycle',
            depPath,
            wd: peerRoot,
            stage: 'postinstall',
            exitCode: 0
          })
        )
      })
      const installer = createRuntimeInstaller({
        runtimesDir,
        cacheDir,
        runPnpm,
        confirmBuildScripts
      })
      if (mode === 'mismatched')
        await expect(installer.install('1.0.0')).rejects.toThrow('无法确认依赖构建完成')
      else await expect(installer.install('1.0.0')).resolves.toMatchObject({ version: '1.0.0' })
      expect(confirmBuildScripts).toHaveBeenCalledWith('1.0.0', [identity])
      expect(runPnpm).toHaveBeenCalledTimes(2)
      expect(await installer.hasIncompleteInstall('1.0.0')).toBe(mode === 'mismatched')
    }
  )

  it('缺少physical exact owner时不凭hash目录/锁名授权', async () => {
    const runtimesDir = tmpDir(),
      cacheDir = tmpDir()
    const runPnpm = vi.fn(async () => {
      await fakeNativePendingState(runtimesDir, cacheDir, '1.0.0', ['native-peer@1.0.0'], {
        'native-peer@1.0.0': 'hashed-owner'
      })
      const owner = buildRoots.get('native-peer@1.0.0')!
      await writeFile(
        join(owner, 'package.json'),
        JSON.stringify({
          name: 'native-peer',
          version: '2.0.0',
          scripts: { install: 'node fixture.cjs' }
        })
      )
      return ignoredBuilds(['native-peer@1.0.0'], 1)
    })
    const confirmBuildScripts = vi.fn(async () => true)
    const installer = createRuntimeInstaller({
      runtimesDir,
      cacheDir,
      runPnpm,
      confirmBuildScripts
    })
    await expect(installer.install('1.0.0')).rejects.toThrow('无法安全恢复')
    expect(confirmBuildScripts).not.toHaveBeenCalled()
    expect(runPnpm).toHaveBeenCalledTimes(1)
  })
})
