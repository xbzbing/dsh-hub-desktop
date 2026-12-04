import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, realpath, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { canonicalProfilePath } from './profile-path'

const owned: Array<{ path: string; token: string }> = []
afterEach(async () => {
  for (const item of owned.splice(0)) {
    const path = await realpath(item.path)
    if (
      !basename(path).startsWith('plugin-profile-path-') ||
      (await readFile(join(path, '.owner'), 'utf8')) !== item.token
    )
      throw new Error('Unowned profile path test root')
    await rm(path, { recursive: true, force: true })
  }
})

it('shares canonical identity before and after a symlinked profile is created', async () => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'plugin-profile-path-')))
  const token = randomUUID()
  owned.push({ path, token })
  await writeFile(join(path, '.owner'), token)
  const actual = join(path, 'actual')
  await mkdir(actual)
  const alias = join(path, 'alias')
  await symlink(actual, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const pending = join(alias, 'profiles', 'web')
  const expected = join(actual, 'profiles', 'web')
  expect(canonicalProfilePath(pending)).toBe(expected)
  await mkdir(expected, { recursive: true })
  expect(canonicalProfilePath(pending)).toBe(expected)
})
