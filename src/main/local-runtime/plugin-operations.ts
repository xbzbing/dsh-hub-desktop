import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  PluginMutationResult,
  PluginOperationPhase,
  PluginOperationSnapshot
} from '@shared/contracts'
import { redactLine, redactSecret } from '@shared/redact'
import { InstanceStoreError } from '../registry/instance-store'
import { isManagedProfileQuarantined, ManagedPluginCommandError } from './plugin-managed-command'
import { pluginMessage } from './plugin-messages'

export interface PluginOperationControl {
  signal: AbortSignal
  setPhase(phase: PluginOperationPhase, detail?: string): Promise<void>
  closeCancellation(): Promise<void>
  checkCancelled(): void
}

interface ActiveOperation {
  snapshot: PluginOperationSnapshot
  controller: AbortController
  settled: Promise<void>
  finish(): void
}

const profileWrites = new Set<string>()
const terminal = new Set<PluginOperationPhase>(['done', 'error', 'cancelled'])

/** 写操作的互斥、阶段与持久化回执；读取状态不触发安装或重试。 */
export function createPluginOperations(dataRoot?: string) {
  const records = new Map<string, PluginOperationSnapshot[]>()
  const active = new Map<string, ActiveOperation>()
  const loading = new Map<string, Promise<void>>()
  const saving = new Map<string, Promise<void>>()
  const intents = new Map<string, string>()
  const owners = new Map<string, string>()
  const fileFor = (instanceId: string) =>
    join(dataRoot ?? '', 'plugin-operations', `${instanceId}.json`)

  function save(instanceId: string): Promise<void> {
    if (dataRoot === undefined) return Promise.resolve()
    const next = (saving.get(instanceId) ?? Promise.resolve()).then(async () => {
      const target = fileFor(instanceId)
      await mkdir(join(dataRoot, 'plugin-operations'), { recursive: true })
      const temp = `${target}.tmp-${randomUUID()}`
      await writeFile(
        temp,
        JSON.stringify(
          (records.get(instanceId) ?? []).map((record) => ({
            ...record,
            intentFingerprint: intents.get(record.operationId)
          }))
        ),
        {
          encoding: 'utf8',
          mode: 0o600
        }
      )
      await rename(temp, target)
    })
    saving.set(
      instanceId,
      next.catch(() => undefined)
    )
    return next
  }

  async function load(instanceId: string): Promise<void> {
    if (records.has(instanceId)) return
    const existing = loading.get(instanceId)
    if (existing) return existing
    const task = (async () => {
      let stored: unknown = []
      if (dataRoot !== undefined) {
        try {
          stored = JSON.parse(await readFile(fileFor(instanceId), 'utf8'))
        } catch {
          stored = []
        }
      }
      const restored: PluginOperationSnapshot[] = []
      if (Array.isArray(stored))
        for (const raw of stored.slice(-20)) {
          if (raw === null || typeof raw !== 'object') continue
          const r = raw as Partial<PluginOperationSnapshot> & { intentFingerprint?: unknown }
          if (
            typeof r.operationId !== 'string' ||
            typeof r.name !== 'string' ||
            r.instanceId !== instanceId ||
            !['install', 'upgrade', 'remove'].includes(r.kind ?? '')
          )
            continue
          if (typeof r.intentFingerprint === 'string' && /^[0-9a-f]{64}$/.test(r.intentFingerprint))
            intents.set(r.operationId, r.intentFingerprint)
          owners.set(r.operationId, instanceId)
          const complete = terminal.has(r.phase as PluginOperationPhase)
          restored.push({
            operationId: r.operationId,
            instanceId,
            name: r.name,
            kind: r.kind as PluginOperationSnapshot['kind'],
            targetVersion: typeof r.targetVersion === 'string' ? r.targetVersion : null,
            phase: complete ? (r.phase as PluginOperationPhase) : 'error',
            canCancel: false,
            detail:
              complete && typeof r.detail === 'string' ? redactSecret(redactLine(r.detail)) : null,
            error: complete
              ? typeof r.error === 'string'
                ? redactSecret(redactLine(r.error))
                : null
              : pluginMessage('main.plugin.operation.interrupted'),
            result:
              r.result &&
              typeof r.result.hasHostSide === 'boolean' &&
              ['applied', 'restart-required', 'overridden'].includes(r.result.application)
                ? {
                    hasHostSide: r.result.hasHostSide,
                    application: r.result.application,
                    ...(typeof r.result.refreshWarning === 'string'
                      ? { refreshWarning: redactSecret(redactLine(r.result.refreshWarning)) }
                      : {})
                  }
                : null,
            updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString()
          })
        }
      records.set(instanceId, restored)
    })()
    loading.set(instanceId, task)
    try {
      await task
    } finally {
      loading.delete(instanceId)
    }
  }

  function busy(profile: string): boolean {
    return profileWrites.has(profile)
  }

  async function claim(
    instanceId: string,
    operationId: string,
    fingerprint: string
  ): Promise<void> {
    if (dataRoot === undefined) {
      if (owners.has(operationId))
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.instanceConflict')
        )
      owners.set(operationId, instanceId)
      return
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId))
      throw new InstanceStoreError(
        'invalid-input',
        pluginMessage('main.plugin.operation.targetConflict')
      )
    const dir = join(dataRoot, 'plugin-operations', 'claims')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, `${operationId}.json`)
    try {
      const handle = await open(target, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ instanceId, fingerprint }))
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let existing: unknown
      try {
        existing = JSON.parse(await readFile(target, 'utf8'))
      } catch {
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.interrupted')
        )
      }
      const binding = existing as { instanceId?: unknown; fingerprint?: unknown }
      if (!binding || binding.instanceId !== instanceId)
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.instanceConflict')
        )
      if (binding.fingerprint !== fingerprint)
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.operation.targetConflict')
        )
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.operation.alreadySubmitted')
      )
    }
    owners.set(operationId, instanceId)
  }

  async function withProfile<T>(profile: string, work: () => Promise<T>): Promise<T> {
    if (isManagedProfileQuarantined(profile))
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.operation.quarantined')
      )
    if (busy(profile))
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.operation.busy'))
    profileWrites.add(profile)
    try {
      return await work()
    } finally {
      profileWrites.delete(profile)
    }
  }

  return {
    busy,
    withProfile,
    async list(instanceId: string): Promise<PluginOperationSnapshot[]> {
      await load(instanceId)
      return structuredClone(records.get(instanceId) ?? [])
    },
    async cancel(instanceId: string, operationId: string): Promise<{ cancelled: boolean }> {
      const running = active.get(operationId)
      if (!running || running.snapshot.instanceId !== instanceId || !running.snapshot.canCancel)
        return { cancelled: false }
      running.controller.abort()
      await running.settled
      return { cancelled: running.snapshot.phase === 'cancelled' }
    },
    async run(
      instanceId: string,
      profile: string,
      input: {
        name: string
        kind: PluginOperationSnapshot['kind']
        targetVersion: string | null
        operationId?: string
        intent?: string
      },
      work: (control: PluginOperationControl) => Promise<PluginMutationResult>
    ): Promise<PluginMutationResult> {
      await load(instanceId)
      const operationId = input.operationId ?? randomUUID()
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            profile,
            name: input.name,
            kind: input.kind,
            targetVersion: input.targetVersion,
            intent: input.intent ?? ''
          })
        )
        .digest('hex')
      const previous = (records.get(instanceId) ?? []).find(
        (item) => item.operationId === operationId
      )
      if (previous) {
        if (
          previous.name !== input.name ||
          previous.kind !== input.kind ||
          previous.targetVersion !== input.targetVersion ||
          intents.get(operationId) !== fingerprint
        )
          throw new InstanceStoreError(
            'invalid-input',
            pluginMessage('main.plugin.operation.targetConflict')
          )
        if (previous.phase === 'done' && previous.result) return previous.result
        throw new InstanceStoreError(
          'invalid-state',
          previous.error ?? pluginMessage('main.plugin.operation.alreadySubmitted')
        )
      }
      if (owners.has(operationId) && owners.get(operationId) !== instanceId)
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.instanceConflict')
        )
      if (active.has(operationId))
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.instanceConflict')
        )
      return withProfile(profile, async () => {
        await claim(instanceId, operationId, fingerprint)
        intents.set(operationId, fingerprint)
        const snapshot: PluginOperationSnapshot = {
          operationId,
          instanceId,
          name: input.name,
          kind: input.kind,
          targetVersion: input.targetVersion,
          phase: 'preparing',
          canCancel: true,
          detail: null,
          error: null,
          result: null,
          updatedAt: new Date().toISOString()
        }
        const controller = new AbortController()
        let finish!: () => void
        const settled = new Promise<void>((resolve) => {
          finish = resolve
        })
        const running = { snapshot, controller, settled, finish }
        const rows = [...(records.get(instanceId) ?? []), snapshot].slice(-20)
        records.set(instanceId, rows)
        active.set(operationId, running)
        const checkCancelled = () => {
          if (controller.signal.aborted)
            throw new InstanceStoreError(
              'invalid-state',
              pluginMessage('main.plugin.operation.cancelledBeforeSwitch')
            )
        }
        try {
          // 回执必须先落盘，才允许产生任何安装或卸载副作用。
          await save(instanceId)
          const result = await work({
            signal: controller.signal,
            checkCancelled,
            async closeCancellation() {
              checkCancelled()
              snapshot.canCancel = false
              snapshot.updatedAt = new Date().toISOString()
              await save(instanceId)
            },
            async setPhase(phase, detail) {
              checkCancelled()
              snapshot.phase = phase
              snapshot.canCancel = phase === 'preparing'
              snapshot.detail = detail === undefined ? null : redactSecret(redactLine(detail))
              snapshot.updatedAt = new Date().toISOString()
              await save(instanceId)
            }
          })
          snapshot.phase = 'done'
          snapshot.canCancel = false
          snapshot.result = result
          snapshot.updatedAt = new Date().toISOString()
          await save(instanceId)
          return result
        } catch (error) {
          const unknown =
            error instanceof ManagedPluginCommandError && error.reason === 'managed-protocol'
          snapshot.phase =
            !unknown && controller.signal.aborted && snapshot.canCancel ? 'cancelled' : 'error'
          snapshot.canCancel = false
          snapshot.error = redactSecret(
            redactLine(error instanceof Error ? error.message : String(error))
          )
          snapshot.updatedAt = new Date().toISOString()
          await save(instanceId).catch(() => undefined)
          throw error
        } finally {
          active.delete(operationId)
          finish()
        }
      })
    }
  }
}
