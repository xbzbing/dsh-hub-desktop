import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  beginLivePluginMutation,
  isManagedProfileQuarantined,
  waitManagedProfileSettled
} from './plugin-managed-command'

const owned = new Map<string, string>()
async function profile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hub-live-marker-'))
  const owner = randomUUID()
  await writeFile(join(dir, '.test-owner'), owner)
  owned.set(dir, owner)
  return dir
}
afterEach(async () => {
  for (const [dir, owner] of owned) {
    if (!resolve(dir).startsWith(resolve(join(tmpdir(), 'hub-live-marker-'))))
      throw new Error('Unexpected test directory')
    if ((await readFile(join(dir, '.test-owner'), 'utf8')) !== owner)
      throw new Error('Test ownership changed')
    await rm(dir, { recursive: true, force: true })
  }
  owned.clear()
})

describe('live mutation durable quarantine', () => {
  it('registers before dispatch and releases only its own marker on trusted settlement', async () => {
    const dir = await profile()
    const marker = join(dir, '.dsh-hub-plugin-quarantine.json')
    const mutation = beginLivePluginMutation(dir)
    expect(existsSync(marker)).toBe(true)
    expect(isManagedProfileQuarantined(dir)).toBe(true)
    expect(() => beginLivePluginMutation(dir)).toThrow()
    mutation.settle()
    mutation.settle()
    await expect(waitManagedProfileSettled(dir)).resolves.toBeUndefined()
    expect(existsSync(marker)).toBe(false)
    expect(isManagedProfileQuarantined(dir)).toBe(false)
    beginLivePluginMutation(dir).settle()
  })

  it('an unknown response remains persistently blocked, not implicitly cancelled or retryable', async () => {
    const dir = await profile()
    const mutation = beginLivePluginMutation(dir)
    mutation.unknown()
    mutation.unknown()
    expect(isManagedProfileQuarantined(dir)).toBe(true)
    expect(() => beginLivePluginMutation(dir)).toThrow()
    const marker = JSON.parse(await readFile(join(dir, '.dsh-hub-plugin-quarantine.json'), 'utf8'))
    expect(marker.reason).toBe('live-response-unknown')
    let settled = false
    void waitManagedProfileSettled(dir).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
  })

  it('does not delete or overwrite a marker whose nonce changed', async () => {
    const dir = await profile()
    const marker = join(dir, '.dsh-hub-plugin-quarantine.json')
    const mutation = beginLivePluginMutation(dir)
    const foreign = JSON.stringify({ nonce: 'another-operation', reason: 'foreign-owner' })
    await writeFile(marker, foreign)
    expect(() => mutation.settle()).toThrow()
    expect(await readFile(marker, 'utf8')).toBe(foreign)
    expect(isManagedProfileQuarantined(dir)).toBe(true)
  })
})
