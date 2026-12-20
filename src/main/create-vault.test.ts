import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const safeStorageMock = vi.hoisted(() => ({
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  encryptStringAsync: vi.fn(async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8')),
  decryptStringAsync: vi.fn(async (payload: Buffer) => ({
    result: payload.toString('utf8').replace(/^enc:/, ''),
    shouldReEncrypt: false
  })),
  getSelectedStorageBackend: vi.fn(() => undefined)
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    commandLine: { hasSwitch: vi.fn(() => false), getSwitchValue: vi.fn(() => '') }
  },
  safeStorage: safeStorageMock
}))

import { createVaultControl } from './create-vault'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hub-create-vault-'))
  vi.resetAllMocks()
  safeStorageMock.isAsyncEncryptionAvailable.mockResolvedValue(true)
  safeStorageMock.encryptStringAsync.mockImplementation(async (plain: string) =>
    Buffer.from(`enc:${plain}`, 'utf8')
  )
  safeStorageMock.decryptStringAsync.mockImplementation(async (payload: Buffer) => ({
    result: payload.toString('utf8').replace(/^enc:/, ''),
    shouldReEncrypt: false
  }))
  safeStorageMock.getSelectedStorageBackend.mockReturnValue(undefined)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('createVaultControl：safeStorage 惰性解析', () => {
  it('创建、状态查询与勾选记住都不探测 safeStorage，首次保存凭据才探测', async () => {
    const control = createVaultControl(dir)
    const resolved = vi.fn()
    control.onSafeStorageResolved(resolved)
    expect(safeStorageMock.isAsyncEncryptionAvailable).not.toHaveBeenCalled()
    expect(control.vault.status()).toEqual({ available: true, degraded: false, instanceCount: 0 })
    expect(control.vault.getPolicy('i1')).toEqual({
      rememberPassword: false,
      rememberSession: false
    })
    expect(control.vault.rememberedIds()).toEqual([])
    expect(control.vault.policyIds()).toEqual([])
    // 没有已存凭据可读时，读取入口也不探测可用性
    expect(await control.vault.getPassword('i1')).toBeNull()
    expect(safeStorageMock.isAsyncEncryptionAvailable).not.toHaveBeenCalled()

    await control.vault.setPolicy('i1', { rememberPassword: true, rememberSession: false })
    expect(safeStorageMock.isAsyncEncryptionAvailable).not.toHaveBeenCalled()

    await control.vault.rememberPassword('i1', 'hunter2')
    expect(safeStorageMock.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(1)
    expect(resolved).toHaveBeenCalledWith(true)
  })

  it('可用性解析为不可用时通知订阅者一次并进入降级模式', async () => {
    safeStorageMock.isAsyncEncryptionAvailable.mockResolvedValueOnce(false)
    const control = createVaultControl(dir)
    const listener = vi.fn()
    control.onSafeStorageResolved(listener)
    expect(listener).not.toHaveBeenCalled()

    await control.vault.setPolicy('i1', { rememberPassword: true, rememberSession: false })
    expect(listener).not.toHaveBeenCalled()
    await control.vault.rememberPassword('i1', 'hunter2')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(false)
    expect(control.vault.status().degraded).toBe(true)

    // 已解析后订阅立即收到结果
    const late = vi.fn()
    control.onSafeStorageResolved(late)
    expect(late).toHaveBeenCalledWith(false)
  })

  it('可用性探测抛错按不可用降级，不阻塞后续流程', async () => {
    safeStorageMock.isAsyncEncryptionAvailable.mockRejectedValueOnce(
      new Error('keychain unavailable')
    )
    const control = createVaultControl(dir)
    await control.vault.setPolicy('i1', { rememberPassword: true, rememberSession: false })
    expect(control.vault.status().degraded).toBe(false)
    await control.vault.rememberPassword('i1', 'hunter2')
    expect(control.vault.status().degraded).toBe(true)
    expect(await control.vault.getPassword('i1')).toBe('hunter2')
    const raw = await readFile(join(dir, 'vault', 'credentials.json'), 'utf8')
    expect(raw).not.toContain('hunter2')
    expect((JSON.parse(raw) as { items: Record<string, unknown> }).items).toEqual({})
  })

  it('可用性解析回调在 vault 提交降级并清空旧条目之后触发', async () => {
    const seed = createVaultControl(dir)
    await seed.vault.setPolicy('i1', { rememberPassword: true, rememberSession: false })
    await seed.vault.rememberPassword('i1', 'hunter2')
    expect(seed.vault.hasPassword('i1')).toBe(true)

    safeStorageMock.isAsyncEncryptionAvailable.mockResolvedValueOnce(false)
    const control = createVaultControl(dir)
    let degradedAtResolve: boolean | null = null
    let rememberedAtResolve: string[] | null = null
    control.onSafeStorageResolved((available) => {
      if (available) return
      degradedAtResolve = control.vault.status().degraded
      rememberedAtResolve = control.vault.rememberedIds()
    })

    expect(await control.vault.getPassword('i1')).toBeNull()
    expect(degradedAtResolve).toBe(true)
    expect(rememberedAtResolve).toEqual([])
  })

  it('首次保存凭据时加密落盘，解密可读回', async () => {
    const control = createVaultControl(dir)
    await control.vault.setPolicy('i1', { rememberPassword: true, rememberSession: false })
    await control.vault.rememberPassword('i1', 'hunter2')

    expect(safeStorageMock.encryptStringAsync).toHaveBeenCalledWith('hunter2')
    const raw = await readFile(join(dir, 'vault', 'credentials.json'), 'utf8')
    expect(raw).not.toContain('hunter2')
    expect(await control.vault.getPassword('i1')).toBe('hunter2')
  })
})
