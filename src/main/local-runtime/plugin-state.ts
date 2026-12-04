/**
 * 插件检查状态的持久化（按实例一份 JSON，落在 `<dataRoot>/plugin-state/<id>.json`）。
 *
 * 检查结果要跨「离开详情页」与「应用重启」保留：用户不升级时，可升级标记一直显示，
 * 直到下次检查、升级或锁定才改写。状态保存候选信息（latest/compatible/目录）与版本锁策略，
 * 是否「有更新」由渲染层拿当前已装版本现算，版本变了标记自然消失。
 *
 * 同时存放「已装版本发布时间」的版本快照：同一版本的发布时间发布后不再变化，取到一次即可
 * 长期复用，下次检查再刷新（见 PluginPublishedSnapshot）。
 *
 * 写入用「临时文件 + rename」原子替换，避免中断留下半截 JSON；读取失败一律当作无状态，
 * 绝不因状态文件损坏影响插件列表。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  PluginAutoDisabled,
  PluginCheckRecord,
  PluginVersionCatalog,
  PluginVersionLock
} from '@shared/contracts'

/** 因与运行时 dsh 不兼容而被自动禁用的插件（单一定义在 @shared/contracts）。 */
export type AutoDisabledPlugin = PluginAutoDisabled

/**
 * 某个插件版本的发布时间快照。
 *
 * 注册表里每个版本的发布时间是固定的（只有发新版才会新增条目），因此安装后取到一次
 * 就可长期保留：带版本号保存，升级换版本后由下一次检查写入新版本的发布时间。
 */
export interface PluginPublishedSnapshot {
  /** 该发布时间对应的插件版本。 */
  version: string
  /** 发布时间（ISO）。 */
  at: string
}

export interface PluginCheckState {
  /** 上次完成检查的时刻（ISO）；null = 尚未检查过。 */
  lastCheckedAt: string | null
  /** 插件名 → 检查结果摘要（仅记录检查过的插件）。 */
  updates: Record<string, PluginCheckRecord>
  /** 插件名 → 已装版本的发布时间快照。 */
  published: Record<string, PluginPublishedSnapshot>
  /** 插件名 → 被禁用时在 `dsh.profile.bundles` 里的索引，重新启用时按它插回原位。 */
  bundleIndex: Record<string, number>
  /** 上次「运行时版本变更后核对插件兼容性」时记录的 dsh 版本；null = 尚未核对过。 */
  runtimeVersion: string | null
  /** 最近一次核对中因不兼容被自动禁用的插件（供界面提示）。 */
  autoDisabled: AutoDisabledPlugin[]
  /** 实例级版本锁定策略，旧状态缺省为未锁定。 */
  versionLocks: Record<string, PluginVersionLock>
}

export interface PluginStateStore {
  read(instanceId: string): Promise<PluginCheckState>
  /** 底层覆盖写入完整快照；业务读改写使用 PluginStateCoordinator.update。 */
  write(instanceId: string, state: PluginCheckState): Promise<void>
}

const EMPTY_STATE: PluginCheckState = {
  lastCheckedAt: null,
  updates: {},
  published: {},
  bundleIndex: {},
  runtimeVersion: null,
  autoDisabled: [],
  versionLocks: {}
}

/** 无状态：字段各自独立，避免调用方改动落回共享常量。 */
function emptyState(): PluginCheckState {
  return {
    ...EMPTY_STATE,
    updates: {},
    published: {},
    bundleIndex: {},
    autoDisabled: [],
    versionLocks: {}
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCatalog(raw: unknown, name: string, current: string): PluginVersionCatalog | null {
  if (!isRecord(raw) || raw.name !== name || raw.current !== current) return null
  if (raw.registry !== 'npmjs' && raw.registry !== 'npmmirror') return null
  if (typeof raw.dshVersion !== 'string' || raw.dshVersion === '') return null
  if (!Array.isArray(raw.versions)) return null
  if (typeof raw.omitted !== 'number' || !Number.isInteger(raw.omitted) || raw.omitted < 0)
    return null
  if (raw.recommended !== null && typeof raw.recommended !== 'string') return null
  if (raw.publishedAt !== null && typeof raw.publishedAt !== 'string') return null
  const versions: PluginVersionCatalog['versions'] = []
  for (const value of raw.versions) {
    if (!isRecord(value) || typeof value.version !== 'string' || value.version === '') return null
    if (value.publishedAt !== null && typeof value.publishedAt !== 'string') return null
    if (!Array.isArray(value.tags) || !value.tags.every((tag) => typeof tag === 'string'))
      return null
    if (typeof value.prerelease !== 'boolean' || typeof value.bundle !== 'boolean') return null
    if (value.deprecated !== null && typeof value.deprecated !== 'string') return null
    if (value.compatible !== null && typeof value.compatible !== 'boolean') return null
    if (value.dshPeer !== null && typeof value.dshPeer !== 'string') return null
    versions.push({
      version: value.version,
      publishedAt: value.publishedAt,
      tags: value.tags,
      prerelease: value.prerelease,
      deprecated: value.deprecated,
      bundle: value.bundle,
      compatible: value.compatible,
      dshPeer: value.dshPeer
    })
  }
  return {
    name,
    current,
    registry: raw.registry,
    dshVersion: raw.dshVersion,
    versions,
    omitted: raw.omitted,
    recommended: raw.recommended,
    publishedAt: raw.publishedAt
  }
}

/** 宽松解析：字段类型不对就丢弃该字段，不因单条脏数据丢掉整份状态。 */
function parseState(raw: unknown): PluginCheckState {
  if (!isRecord(raw)) return emptyState()
  const lastCheckedAt = typeof raw.lastCheckedAt === 'string' ? raw.lastCheckedAt : null
  const updates: Record<string, PluginCheckRecord> = {}
  const source = isRecord(raw.updates) ? raw.updates : {}
  for (const [name, value] of Object.entries(source)) {
    if (!isRecord(value)) continue
    if (typeof value.latest !== 'string' || value.latest === '') continue
    // 缺「检查时的已装版本」的记录无法校验是否仍适用（更早版本写入的），一律丢弃：
    // 宁可回到「未检查」，也不拿可能过期的候选信息当结果。
    if (typeof value.current !== 'string' || value.current === '') continue
    const catalog = parseCatalog(value.catalog, name, value.current)
    updates[name] = {
      current: value.current,
      latest: value.latest,
      compatible: value.compatible !== false,
      dshPeer: typeof value.dshPeer === 'string' ? value.dshPeer : null,
      dshVersion: typeof value.dshVersion === 'string' ? value.dshVersion : null,
      ...(catalog === null ? {} : { catalog })
    }
  }
  const published: Record<string, PluginPublishedSnapshot> = {}
  const publishedSource = isRecord(raw.published) ? raw.published : {}
  for (const [name, value] of Object.entries(publishedSource)) {
    if (!isRecord(value)) continue
    if (typeof value.version !== 'string' || value.version === '') continue
    if (typeof value.at !== 'string' || value.at === '') continue
    published[name] = { version: value.version, at: value.at }
  }
  const bundleIndex: Record<string, number> = {}
  const indexSource = isRecord(raw.bundleIndex) ? raw.bundleIndex : {}
  for (const [name, value] of Object.entries(indexSource)) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0)
      bundleIndex[name] = value
  }
  const runtimeVersion = typeof raw.runtimeVersion === 'string' ? raw.runtimeVersion : null
  const autoDisabled: AutoDisabledPlugin[] = []
  if (Array.isArray(raw.autoDisabled)) {
    for (const item of raw.autoDisabled) {
      if (!isRecord(item)) continue
      if (typeof item.name !== 'string' || typeof item.version !== 'string') continue
      autoDisabled.push({
        name: item.name,
        version: item.version,
        dshVersion: typeof item.dshVersion === 'string' ? item.dshVersion : ''
      })
    }
  }
  const versionLocks: Record<string, PluginVersionLock> = {}
  if (isRecord(raw.versionLocks)) {
    for (const [name, value] of Object.entries(raw.versionLocks)) {
      if (!isRecord(value)) continue
      if (typeof value.version !== 'string' || value.version === '') continue
      if (typeof value.lockedAt !== 'string' || value.lockedAt === '') continue
      Object.defineProperty(versionLocks, name, {
        value: { version: value.version, lockedAt: value.lockedAt },
        enumerable: true,
        configurable: true,
        writable: true
      })
    }
  }
  return {
    lastCheckedAt,
    updates,
    published,
    bundleIndex,
    runtimeVersion,
    autoDisabled,
    versionLocks
  }
}

export type PluginStateMutation = (
  state: PluginCheckState
) => PluginCheckState | null | Promise<PluginCheckState | null>

export interface PluginStateCoordinator {
  /** 读取排在此前提交的写入之后，返回与底层存储隔离的快照。 */
  read(instanceId: string): Promise<PluginCheckState>
  /** 同一实例的读取、改动与落盘在同一个队列内完成；null 表示不写入。 */
  update(instanceId: string, mutation: PluginStateMutation): Promise<void>
  /** name 指定时为该插件的锁策略修订，否则为实例状态修订。 */
  revision(instanceId: string, name?: string): number
}

const coordinators = new WeakMap<PluginStateStore, PluginStateCoordinator>()

/** 同一存储对象共享串行入口，注入的内存存储也遵循相同的读改写语义。 */
export function createPluginStateCoordinator(
  store: PluginStateStore | PluginStateCoordinator
): PluginStateCoordinator {
  if ('update' in store) return store
  const existing = coordinators.get(store)
  if (existing) return existing
  const queues = new Map<string, Promise<unknown>>()
  const revisions = new Map<string, number>()
  const lockRevisions = new Map<string, Map<string, number>>()

  function enqueue<T>(instanceId: string, action: () => Promise<T>): Promise<T> {
    const pending = (queues.get(instanceId) ?? Promise.resolve()).then(action)
    const settled = pending.catch(() => undefined)
    queues.set(instanceId, settled)
    void settled.then(() => {
      if (queues.get(instanceId) === settled) queues.delete(instanceId)
    })
    return pending
  }

  async function readSnapshot(instanceId: string): Promise<PluginCheckState> {
    const state = structuredClone(await store.read(instanceId))
    return { ...state, versionLocks: state.versionLocks ?? {} }
  }

  const coordinator: PluginStateCoordinator = {
    read: (instanceId) => enqueue(instanceId, () => readSnapshot(instanceId)),
    update: (instanceId, mutation) =>
      enqueue(instanceId, async () => {
        const previous = await readSnapshot(instanceId)
        const next = await mutation(structuredClone(previous))
        if (next === null) return
        await store.write(instanceId, next)
        revisions.set(instanceId, (revisions.get(instanceId) ?? 0) + 1)
        const changedNames = new Set([
          ...Object.keys(previous.versionLocks),
          ...Object.keys(next.versionLocks)
        ])
        for (const name of changedNames) {
          const before = Object.hasOwn(previous.versionLocks, name)
            ? previous.versionLocks[name]
            : undefined
          const after = Object.hasOwn(next.versionLocks, name) ? next.versionLocks[name] : undefined
          if (before?.version === after?.version && before?.lockedAt === after?.lockedAt) continue
          let instanceRevisions = lockRevisions.get(instanceId)
          if (!instanceRevisions) {
            instanceRevisions = new Map()
            lockRevisions.set(instanceId, instanceRevisions)
          }
          instanceRevisions.set(name, (instanceRevisions.get(name) ?? 0) + 1)
        }
      }),
    revision: (instanceId, name) =>
      name === undefined
        ? (revisions.get(instanceId) ?? 0)
        : (lockRevisions.get(instanceId)?.get(name) ?? 0)
  }
  coordinators.set(store, coordinator)
  return coordinator
}

export function createPluginStateStore(dataRoot: string): PluginStateStore {
  const dir = join(dataRoot, 'plugin-state')
  const fileFor = (instanceId: string): string => join(dir, `${instanceId}.json`)

  return {
    async read(instanceId: string): Promise<PluginCheckState> {
      try {
        return parseState(JSON.parse(await readFile(fileFor(instanceId), 'utf8')))
      } catch {
        return emptyState()
      }
    },

    async write(instanceId: string, state: PluginCheckState): Promise<void> {
      await mkdir(dir, { recursive: true })
      const target = fileFor(instanceId)
      const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, target)
    }
  }
}
