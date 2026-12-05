import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  PluginMutationResult,
  PluginOperationPhase,
  PluginOperationSnapshot,
  PluginQueuePauseReason
} from '@shared/contracts'
import { redactLine, redactSecret } from '@shared/redact'
import { InstanceStoreError } from '../registry/instance-store'
import { ManagedPluginCommandError, isManagedProfileQuarantined } from './plugin-managed-command'
import { pluginMessage } from './plugin-messages'
import {
  profileOperationBusy,
  reportPluginWriteFailure,
  waitForPluginProfileIdle,
  withPluginProfile
} from './plugin-profile-window'
import { PluginUpdateRecoveryError } from './plugin-update-errors'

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
  started?: boolean
}

export interface PluginOperationInput {
  name: string
  kind: PluginOperationSnapshot['kind']
  targetVersion: string | null
  operationId?: string
  intent?: string
}

export interface QueuedPluginOperation {
  snapshot: PluginOperationSnapshot
  settled: Promise<void>
  signal: AbortSignal
  execute(
    work: (control: PluginOperationControl) => Promise<PluginMutationResult>
  ): Promise<PluginMutationResult>
  update(position: number | null, reason: PluginQueuePauseReason | null): Promise<void>
  recordReason(reason: PluginQueuePauseReason): Promise<void>
}

const terminal = new Set<PluginOperationPhase>(['done', 'error', 'cancelled'])

/** 写操作的互斥、阶段与持久化回执；读取状态不触发安装或重试。 */
export function createPluginOperations(dataRoot?: string) {
  const records = new Map<string, PluginOperationSnapshot[]>()
  const active = new Map<string, ActiveOperation>()
  const loading = new Map<string, Promise<void>>()
  const saving = new Map<string, Promise<void>>()
  const intents = new Map<string, string>()
  const owners = new Map<string, string>()
  let admissionClosed = false
  function trim(instanceId: string): void {
    const rows = records.get(instanceId) ?? []
    const history = rows.filter((row) => terminal.has(row.phase)).slice(-20)
    const retained = new Set(history)
    records.set(
      instanceId,
      rows.filter((row) => !terminal.has(row.phase) || retained.has(row))
    )
  }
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
        for (const raw of stored.slice(-200)) {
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
          // 同一标识已归属其它实例时保留首个归属，避免历史文件互相篡改。
          if (!owners.has(r.operationId)) owners.set(r.operationId, instanceId)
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
            updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
            ...(Object.hasOwn(r, 'queuePosition') ? { queuePosition: null, pauseReason: null } : {})
          })
        }
      records.set(instanceId, restored)
      trim(instanceId)
    })()
    loading.set(instanceId, task)
    try {
      await task
    } finally {
      loading.delete(instanceId)
    }
  }

  function busy(profile: string): boolean {
    return profileOperationBusy(profile)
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
    if (admissionClosed)
      throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.shutdown'))
    return withPluginProfile(profile, work)
  }

  function fingerprintFor(profile: string, input: PluginOperationInput): string {
    return createHash('sha256')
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
  }

  function previousFor(
    instanceId: string,
    operationId: string,
    fingerprint: string
  ): PluginOperationSnapshot | undefined {
    const previous = (records.get(instanceId) ?? []).find(
      (item) => item.operationId === operationId
    )
    if (previous && intents.get(operationId) !== fingerprint)
      throw new InstanceStoreError(
        'invalid-input',
        pluginMessage('main.plugin.operation.targetConflict')
      )
    if (owners.has(operationId) && owners.get(operationId) !== instanceId)
      throw new InstanceStoreError(
        'invalid-state',
        pluginMessage('main.plugin.operation.instanceConflict')
      )
    return previous
  }

  async function registerOperation(
    instanceId: string,
    operationId: string,
    fingerprint: string,
    input: PluginOperationInput,
    phase: 'queued' | 'preparing'
  ): Promise<ActiveOperation> {
    await claim(instanceId, operationId, fingerprint)
    intents.set(operationId, fingerprint)
    const snapshot: PluginOperationSnapshot = {
      operationId,
      instanceId,
      name: input.name,
      kind: input.kind,
      targetVersion: input.targetVersion,
      phase,
      canCancel: true,
      detail: null,
      error: null,
      result: null,
      updatedAt: new Date().toISOString(),
      ...(phase === 'queued' ? { queuePosition: null, pauseReason: null } : {})
    }
    const controller = new AbortController()
    let finish!: () => void
    const settled = new Promise<void>((resolve) => {
      finish = resolve
    })
    const running: ActiveOperation = {
      snapshot,
      controller,
      settled,
      finish,
      started: phase === 'preparing'
    }
    records.set(instanceId, [...(records.get(instanceId) ?? []), snapshot])
    trim(instanceId)
    active.set(operationId, running)
    try {
      // 接受回执先落盘；保存失败不能 dispatch 包操作。
      await save(instanceId)
    } catch (error) {
      snapshot.phase = 'error'
      snapshot.canCancel = false
      snapshot.error = redactSecret(
        redactLine(error instanceof Error ? error.message : String(error))
      )
      active.delete(operationId)
      finish()
      throw error
    }
    return running
  }

  async function executeOperation(
    running: ActiveOperation,
    work: (control: PluginOperationControl) => Promise<PluginMutationResult>
  ): Promise<PluginMutationResult> {
    const { snapshot, controller } = running
    const instanceId = snapshot.instanceId
    if (admissionClosed) controller.abort()
    running.started = true
    snapshot.phase = 'preparing'
    if (Object.hasOwn(snapshot, 'queuePosition')) {
      snapshot.queuePosition = null
      snapshot.pauseReason = null
    }
    const checkCancelled = () => {
      if (controller.signal.aborted)
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.cancelledBeforeSwitch')
        )
    }
    try {
      await save(instanceId)
      checkCancelled()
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
      trim(instanceId)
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
      trim(instanceId)
      await save(instanceId).catch(() => undefined)
      throw error
    } finally {
      active.delete(snapshot.operationId)
      running.finish()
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
      if (!running.started) {
        running.snapshot.phase = 'cancelled'
        running.snapshot.canCancel = false
        running.snapshot.queuePosition = null
        running.snapshot.pauseReason = null
        running.snapshot.updatedAt = new Date().toISOString()
        try {
          await save(instanceId)
        } finally {
          active.delete(operationId)
          trim(instanceId)
          running.finish()
        }
      }
      await running.settled
      return { cancelled: running.snapshot.phase === 'cancelled' }
    },
    async replayQueued(
      instanceId: string,
      profile: string,
      input: PluginOperationInput & { operationId: string }
    ): Promise<PluginOperationSnapshot | null> {
      await load(instanceId)
      const { operationId } = input
      const row = (records.get(instanceId) ?? []).find((item) => item.operationId === operationId)
      if (!row) {
        if (owners.has(operationId) && owners.get(operationId) !== instanceId)
          throw new InstanceStoreError(
            'invalid-state',
            pluginMessage('main.plugin.operation.instanceConflict')
          )
        return null
      }
      const fingerprint = fingerprintFor(profile, input)
      previousFor(instanceId, operationId, fingerprint)
      if (row.kind !== 'upgrade')
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.operation.targetConflict')
        )
      return structuredClone(row)
    },
    async createQueued(
      instanceId: string,
      profile: string,
      input: PluginOperationInput
    ): Promise<QueuedPluginOperation> {
      if (admissionClosed)
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.shutdown'))
      await load(instanceId)
      const operationId = input.operationId ?? randomUUID()
      const fingerprint = fingerprintFor(profile, input)
      if (previousFor(instanceId, operationId, fingerprint) || active.has(operationId))
        throw new InstanceStoreError(
          'invalid-state',
          pluginMessage('main.plugin.operation.alreadySubmitted')
        )
      const running = await registerOperation(instanceId, operationId, fingerprint, input, 'queued')
      return {
        snapshot: running.snapshot,
        settled: running.settled,
        signal: running.controller.signal,
        execute(work) {
          if (running.started || terminal.has(running.snapshot.phase))
            return Promise.reject(
              new InstanceStoreError(
                'invalid-state',
                pluginMessage('main.plugin.operation.alreadySubmitted')
              )
            )
          return executeOperation(running, work)
        },
        async update(position, reason) {
          if (running.started || terminal.has(running.snapshot.phase)) return
          running.snapshot.phase = reason ? 'paused' : 'queued'
          running.snapshot.queuePosition = position
          running.snapshot.pauseReason = reason
            ? { ...reason, message: redactSecret(redactLine(reason.message)) }
            : null
          running.snapshot.updatedAt = new Date().toISOString()
          await save(instanceId)
        },
        async recordReason(reason) {
          running.snapshot.pauseReason = {
            ...reason,
            message: redactSecret(redactLine(reason.message))
          }
          await save(instanceId)
        }
      }
    },
    async drain(): Promise<void> {
      await Promise.all(
        [...active.values()].filter((item) => item.started).map((item) => item.settled)
      )
    },
    async stopAdmission(): Promise<void> {
      admissionClosed = true
      const cancellable = [...active.values()].filter(
        (item) => item.started && item.snapshot.canCancel
      )
      for (const item of cancellable) item.controller.abort()
      await Promise.all(cancellable.map((item) => item.settled))
    },
    async run(
      instanceId: string,
      profile: string,
      input: PluginOperationInput,
      work: (control: PluginOperationControl) => Promise<PluginMutationResult>
    ): Promise<PluginMutationResult> {
      if (admissionClosed)
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.shutdown'))
      await load(instanceId)
      if (admissionClosed)
        throw new InstanceStoreError('invalid-state', pluginMessage('main.plugin.queue.shutdown'))
      const operationId = input.operationId ?? randomUUID()
      const fingerprint = fingerprintFor(profile, input)
      const previous = previousFor(instanceId, operationId, fingerprint)
      if (previous) {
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
      // 只读清单窗口通常在一秒内结束；空闲界面发起的直接写不应因此报 busy。
      if (profileOperationBusy(profile)) await waitForPluginProfileIdle(profile, 2_000)
      return withProfile(profile, async () => {
        let running: ActiveOperation | undefined
        try {
          running = await registerOperation(
            instanceId,
            operationId,
            fingerprint,
            input,
            'preparing'
          )
          return await executeOperation(running, work)
        } catch (error) {
          if (running?.snapshot.phase !== 'cancelled')
            reportPluginWriteFailure(profile, {
              quarantined: isManagedProfileQuarantined(profile),
              recoveryRequired: error instanceof PluginUpdateRecoveryError
            })
          throw error
        }
      })
    }
  }
}
