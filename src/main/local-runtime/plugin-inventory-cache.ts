/**
 * profile 清单（`dsh plugin list --json` 的依赖映射 + 加载清单）的进程内缓存。
 *
 * 清单是纯本地读，但每次都要起一个 dsh 子进程（实测 0.4–1.9 秒）。一次批量检查里每个插件
 * 各读一遍、升级路径上前后各读几遍，其中绝大多数读到的是同一份 profile。这里按 profile 目录
 * 缓存原始依赖映射与加载清单，装配（读各插件 manifest / icon / locale）仍由调用方每次重做，
 * 因此 node_modules 里的内容变化不受缓存影响。
 *
 * 有效性判据（三者任一不满足即重新读取）：
 * - profile 指纹（package.json + pnpm-lock.yaml 的内容哈希）：任何依赖或加载清单变更都会改这两个文件；
 * - 显式失效：本进程发起的 profile 写操作（包变更、运行中 Host 的写请求、改加载清单）前后调用 invalidate；
 * - 存活时间：兜住「指纹没变但磁盘上的依赖布局已变」的极端情况。
 *
 * profile 正处于本进程的写窗口时既不读缓存也不写缓存：读到的清单可能跨在一次切换中间。
 */
import type { LocalInstance } from '@shared/contracts'
import type { DshCommandEntry } from './plugin-dsh-entry'

/** `list --json` 里单个依赖的原始条目。 */
export type ProfileDependencyEntry = {
  from?: string
  version?: string
  resolved?: string
  path?: string
}

export interface ProfileInventory {
  /** `list --json` 首个 profile 条目的 dependencies；解析失败时为空映射。 */
  dependencies: Record<string, ProfileDependencyEntry>
  /** `dsh.profile.bundles`；profile 尚未初始化（读不到 package.json）时为 null。 */
  bundles: readonly string[] | null
}

export interface ProfileInventoryCacheDeps {
  /** profile 目录（规范化后的绝对路径），同时作为缓存键。 */
  profileDir(instance: LocalInstance): string
  /** profile 指纹；内容不变即视为同一份清单。 */
  fingerprint(profileDir: string): Promise<string>
  /** 该 profile 是否正处于本进程的插件写窗口。 */
  busy(profileDir: string): boolean
  /** 真正读取一次清单（起子进程）。 */
  load(instance: LocalInstance, resolved: DshCommandEntry): Promise<ProfileInventory>
  /** 缓存存活时间；缺省 5 秒。 */
  ttlMs?: number
  /** 时钟（注入便于测试）。 */
  now?: () => number
}

export interface ProfileInventoryCache {
  read(instance: LocalInstance, resolved: DshCommandEntry): Promise<ProfileInventory>
  /** 该 profile 的缓存作废；下一次 read 重新起子进程。 */
  invalidate(profileDir: string): void
  clear(): void
}

interface Entry {
  fingerprint: string
  at: number
  value: Promise<ProfileInventory>
}

const DEFAULT_TTL_MS = 5_000

export function createProfileInventoryCache(
  deps: ProfileInventoryCacheDeps
): ProfileInventoryCache {
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS
  const now = deps.now ?? Date.now
  const entries = new Map<string, Entry>()

  /** 交给调用方的清单只读：缓存里的同一份对象会被多个读者共享。 */
  function freeze(inventory: ProfileInventory): ProfileInventory {
    for (const dependency of Object.values(inventory.dependencies)) Object.freeze(dependency)
    Object.freeze(inventory.dependencies)
    return Object.freeze(inventory)
  }

  return {
    async read(instance, resolved) {
      const dir = deps.profileDir(instance)
      const fingerprint = await deps.fingerprint(dir)
      // 写窗口内的读取既不复用也不落缓存。
      if (deps.busy(dir)) return deps.load(instance, resolved)
      // 同一 profile 可能被不同 dsh 入口的实例共用：按「目录 + 入口 + 版本」分槽，入口不同的结果互不共享。
      const key = `${dir}\u0000${resolved.entry}\u0000${resolved.version}`
      const cached = entries.get(key)
      // 并发读取合并为一次子进程：指纹与 dsh 入口都一致时，后到者复用先到者的在飞结果。
      if (cached !== undefined && cached.fingerprint === fingerprint && now() - cached.at < ttlMs) {
        try {
          return await cached.value
        } catch (error) {
          if (entries.get(key) === cached) entries.delete(key)
          throw error
        }
      }
      const entry: Entry = {
        fingerprint,
        at: now(),
        value: deps.load(instance, resolved).then(freeze)
      }
      entries.set(key, entry)
      try {
        return await entry.value
      } catch (error) {
        if (entries.get(key) === entry) entries.delete(key)
        throw error
      }
    },
    invalidate(profileDir) {
      // 该 profile 的所有入口槽一并作废。
      for (const key of [...entries.keys()]) {
        if (key.startsWith(`${profileDir}\u0000`)) entries.delete(key)
      }
    },
    clear() {
      entries.clear()
    }
  }
}
