import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { localInstance } from './plugin-manager.testkit'
import type { LocalInstance } from '@shared/contracts'
import { pluginMessage } from './plugin-messages'
import type { PluginProfileLease } from './plugin-live-contracts'
import { acquirePluginMutationProfile } from './plugin-profile-admission'

function setup(shared = true) {
  const sharedProfilesDir = resolve('fixtures/shared/profiles')
  const release = vi.fn()
  const assertCurrent = vi.fn(async () => undefined)
  const lease: PluginProfileLease = {
    mode: 'offline',
    profileDir: shared
      ? resolve(sharedProfilesDir, 'web')
      : resolve('fixtures/private/profiles/web'),
    release,
    assertCurrent
  }
  const acquire = vi.fn<(instance: LocalInstance) => Promise<PluginProfileLease>>(async () => lease)
  const hasUnmanagedProfile = vi.fn<(profile: string) => Promise<boolean>>(async () => false)
  return { lease, release, assertCurrent, acquire, hasUnmanagedProfile, sharedProfilesDir }
}

describe('shared profile offline admission', () => {
  it('refuses a possibly active external Host in the target shared profile without stopping it', async () => {
    const fixture = setup()
    fixture.hasUnmanagedProfile.mockResolvedValue(true)
    await expect(
      acquirePluginMutationProfile(
        localInstance({ useDefaultSpace: true, launcher: 'duush' }),
        fixture
      )
    ).rejects.toThrow(pluginMessage('main.plugin.runtime.sharedUnknown'))
    expect(fixture.hasUnmanagedProfile).toHaveBeenCalledWith('web')
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('does not block a different profile because an external web profile exists', async () => {
    const fixture = setup()
    const lease: PluginProfileLease = {
      ...fixture.lease,
      profileDir: resolve(fixture.sharedProfilesDir, 'other')
    }
    fixture.acquire.mockResolvedValue(lease)
    fixture.hasUnmanagedProfile.mockImplementation(async (profile) => profile === 'web')
    await expect(
      acquirePluginMutationProfile(
        localInstance({ useDefaultSpace: true, profile: 'other' }),
        fixture
      )
    ).resolves.toBe(lease)
    expect(fixture.hasUnmanagedProfile).toHaveBeenCalledExactlyOnceWith('other')
    expect(fixture.release).not.toHaveBeenCalled()
  })

  it('does not query unrelated external Hosts for an isolated private profile', async () => {
    const fixture = setup(false)
    await expect(acquirePluginMutationProfile(localInstance(), fixture)).resolves.toBe(
      fixture.lease
    )
    expect(fixture.hasUnmanagedProfile).not.toHaveBeenCalled()
  })

  it('live official operations do not use an offline process-table veto', async () => {
    const fixture = setup()
    const live: PluginProfileLease = {
      mode: 'live',
      profileDir: fixture.lease.profileDir,
      release: fixture.release,
      assertCurrent: fixture.assertCurrent,
      accessUrl: 'http://127.0.0.1:12345/',
      port: 12345,
      version: '0.2.3-alpha.3'
    }
    fixture.acquire.mockResolvedValue(live)
    await expect(
      acquirePluginMutationProfile(localInstance({ useDefaultSpace: true }), fixture)
    ).resolves.toBe(live)
    expect(fixture.hasUnmanagedProfile).not.toHaveBeenCalled()
  })

  it('process query failure is not interpreted as an unused shared profile', async () => {
    const fixture = setup()
    fixture.hasUnmanagedProfile.mockRejectedValue(new Error('probe failed'))
    await expect(
      acquirePluginMutationProfile(localInstance({ useDefaultSpace: true }), fixture)
    ).rejects.toThrow()
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it('checks both the selected profile alias and its resolved shared profile name', async () => {
    const fixture = setup()
    await acquirePluginMutationProfile(
      localInstance({ useDefaultSpace: true, profile: 'alias' }),
      fixture
    )
    expect(fixture.hasUnmanagedProfile.mock.calls).toEqual([['alias'], ['web']])
    expect(fixture.assertCurrent).toHaveBeenCalledOnce()
  })
})
