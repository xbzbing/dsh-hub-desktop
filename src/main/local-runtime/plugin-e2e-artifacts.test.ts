import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, realpath, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createE2EPluginArtifactFetcher } from './plugin-e2e-artifacts'

const owned: Array<{ path: string; token: string }> = []

async function fixture() {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'plugin-e2e-artifact-')))
  const token = randomUUID()
  owned.push({ path, token })
  await writeFile(join(path, '.owner'), token)
  const root = join(path, 'hub-data', 'e2e-plugin-fixture')
  await mkdir(root, { recursive: true })
  await writeFile(
    join(root, 'plugin-artifact-fixture.json'),
    JSON.stringify({
      json: { 'https://registry.npmjs.org/demo/1.0.0': { name: 'demo', version: '1.0.0' } },
      bytes: { 'https://registry.npmjs.org/demo.tgz': Buffer.from('test').toString('base64') }
    })
  )
  return root
}

afterEach(async () => {
  for (const item of owned.splice(0)) {
    const path = await realpath(item.path)
    if (
      !basename(path).startsWith('plugin-e2e-artifact-') ||
      (await readFile(join(path, '.owner'), 'utf8')) !== item.token
    )
      throw new Error('Refusing cleanup of an unowned test directory')
    await rm(path, { recursive: true, force: true })
  }
})

describe('isolated plugin artifact fixture adapter', () => {
  it('normal execution does not read any fixture', () => {
    expect(
      createE2EPluginArtifactFetcher({
        dataRoot: '/not-a-real-directory',
        enabled: false,
        packaged: false
      })
    ).toBeUndefined()
  })

  it('rejects packaged execution and non-isolated data overrides', async () => {
    const root = await fixture()
    expect(() =>
      createE2EPluginArtifactFetcher({
        dataRoot: root,
        dataDir: root,
        enabled: true,
        packaged: true
      })
    ).toThrow('isolated development')
    expect(() =>
      createE2EPluginArtifactFetcher({
        dataRoot: root,
        dataDir: `${root}-other`,
        enabled: true,
        packaged: false
      })
    ).toThrow('isolated development')
    const ordinary = join(root, 'ordinary-profile')
    await mkdir(ordinary)
    expect(() =>
      createE2EPluginArtifactFetcher({
        dataRoot: ordinary,
        dataDir: ordinary,
        enabled: true,
        packaged: false
      })
    ).toThrow('isolated development')
  })

  it('serves only explicit local entries without network access', async () => {
    const root = await fixture()
    const network = vi.spyOn(globalThis, 'fetch')
    try {
      const adapter = createE2EPluginArtifactFetcher({
        dataRoot: root,
        dataDir: root,
        enabled: true,
        packaged: false
      })!
      const answer = (await adapter.fetchJson('https://registry.npmjs.org/demo/1.0.0')) as {
        name: string
      }
      expect(answer.name).toBe('demo')
      answer.name = 'modified'
      expect(await adapter.fetchJson('https://registry.npmjs.org/demo/1.0.0')).toMatchObject({
        name: 'demo'
      })
      expect((await adapter.fetchBytes('https://registry.npmjs.org/demo.tgz')).toString()).toBe(
        'test'
      )
      await expect(adapter.fetchBytes('https://registry.npmjs.org/missing.tgz')).rejects.toThrow(
        'Missing isolated'
      )
      await expect(
        adapter.fetchBytes('https://registry.npmjs.org/demo.tgz', { maxBytes: 3 })
      ).rejects.toThrow('exceeds')
      await expect(adapter.postJson('https://registry.npmjs.org/demo', {})).rejects.toThrow(
        'never posts'
      )
      expect(network).not.toHaveBeenCalled()
    } finally {
      network.mockRestore()
    }
  })
})
