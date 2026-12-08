import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createPluginManager, type PluginManagerOptions } from './plugin-manager'
import {
  LIST_JSON,
  baseOptions,
  fakeRun,
  localInstance,
  manifestFor,
  tempRoots
} from './plugin-manager.testkit'

const NAME = '@xbzbing/dsh-git-panel'
const listCalls = (run: ReturnType<typeof fakeRun>): number =>
  run.mock.calls.filter(([, args]) => args.includes('list')).length

describe('createPluginManager 清单读取', () => {
  it('并发检查同一 profile 的不同插件：清单只起一次 list 子进程', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const instance = localInstance()
    await Promise.all([manager.check(instance, NAME), manager.check(instance, 'dsh-free-search')])
    expect(listCalls(run)).toBe(1)
  })

  it('连续检查同一 profile：指纹未变时复用清单', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const instance = localInstance()
    await manager.check(instance, NAME)
    await manager.check(instance, NAME)
    expect(listCalls(run)).toBe(1)
  })

  it('列表与检查共享同一份清单：先列后查不再重跑 list', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const instance = localInstance()
    await manager.list(instance, 'zh')
    await manager.check(instance, NAME)
    expect(listCalls(run)).toBe(1)
  })

  it('运行中卸载：判 host 半直接读包清单，全程不起 list 子进程', async () => {
    const run = fakeRun()
    const options = baseOptions(run)
    const release = vi.fn()
    const acquireProfile: NonNullable<PluginManagerOptions['acquireProfile']> = async () => ({
      mode: 'live',
      profileDir: '/fixture-profile',
      accessUrl: 'http://127.0.0.1:12345/',
      port: 12345,
      version: '0.1.7-rc.2',
      assertCurrent: async () => undefined,
      release
    })
    const manager = createPluginManager({
      ...options,
      acquireProfile,
      executeLiveAuxiliary: async () => ({ application: 'applied', hasHostSide: true })
    })
    const result = await manager.remove(localInstance(), NAME)
    expect(result.hasHostSide).toBe(true)
    expect(listCalls(run)).toBe(0)
  })

  it('离线卸载：写前清单与包身份共用一次读取，写后核验另读一次', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const result = await manager.remove(localInstance(), NAME)
    expect(result.hasHostSide).toBe(true)
    expect(listCalls(run)).toBe(2)
  })

  it('卸载：顶层包清单读不到时回退 list --json 判定 host 半', async () => {
    const run = fakeRun()
    const options = baseOptions(run)
    const manager = createPluginManager({
      ...options,
      // 只有 profile 顶层 node_modules 读不到清单：infoFromPath 才会回退到 list 给出的路径。
      readManifest: (dir) =>
        dir.includes('/profiles/web/node_modules/')
          ? null
          : (run.readManifest(dir) ?? manifestFor(dir))
    })
    const result = await manager.remove(localInstance(), NAME)
    expect(result.hasHostSide).toBe(true)
    expect(listCalls(run)).toBeGreaterThan(0)
  })

  /** 真实 profile 目录：指纹取 package.json + pnpm-lock.yaml 的内容哈希。 */
  async function realProfile(): Promise<{ dataRoot: string; profileDir: string }> {
    const dataRoot = await mkdtemp(join(tmpdir(), 'hub-inventory-'))
    tempRoots.push(dataRoot)
    const profileDir = join(dataRoot, 'homes', 'inst-1', 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web"}\n')
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    return { dataRoot, profileDir }
  }

  it('真实 profile 内容变化后重新读取清单（指纹接线）', async () => {
    const { dataRoot, profileDir } = await realProfile()
    const run = fakeRun()
    const manager = createPluginManager({ ...baseOptions(run), dataRoot })
    const instance = localInstance()
    await manager.list(instance, 'zh')
    await manager.list(instance, 'zh')
    expect(listCalls(run)).toBe(1)
    // 外部改写依赖清单（等价于终端里 dsh plugin add）：指纹变化后必须重读。
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nimporters: {}\n')
    await manager.list(instance, 'zh')
    expect(listCalls(run)).toBe(2)
  })

  it('目录读取期间 profile 被外部改写：按「检查期间已变更」拒绝', async () => {
    const { dataRoot, profileDir } = await realProfile()
    const run = fakeRun()
    const original = run.getMockImplementation()
    if (!original) throw new Error('必须提供状态化命令 fixture')
    run.mockImplementation(async (...args) => {
      const result = await original(...args)
      // 目录读取（view versions）返回后、复核指纹之前，profile 被外部改写。
      if (args[1].includes('versions'))
        await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web","x":1}\n')
      return result
    })
    const manager = createPluginManager({ ...baseOptions(run), dataRoot })
    await expect(manager.check(localInstance(), NAME)).rejects.toMatchObject({
      code: 'invalid-state'
    })
    // 拒绝发生在目录读取之后：没有把结果落成可升级标记。
    expect((await manager.checkState(localInstance())).updates).toEqual({})
  })

  it('卸载改写依赖后，后续清单读取拿到新内容', async () => {
    const run = fakeRun()
    const manager = createPluginManager(baseOptions(run))
    const instance = localInstance()
    const before = await manager.list(instance, 'zh')
    expect(before.map((plugin) => plugin.name)).toEqual(
      Object.keys(JSON.parse(LIST_JSON)[0].dependencies)
    )
    await manager.remove(instance, NAME)
    const after = await manager.list(instance, 'zh')
    expect(after.map((plugin) => plugin.name)).not.toContain(NAME)
  })
})
