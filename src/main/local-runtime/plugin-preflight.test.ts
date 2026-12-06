import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPluginPreflight, PluginPreflightError } from './plugin-preflight'
import type { CommandRunner } from './exec-file'

const roots: string[] = []
function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'dsh-hub-preflight-test-'))
  roots.push(value)
  return value
}
afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true })
})

function profile(files: Record<string, string>): string {
  const directory = root()
  for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content)
  return directory
}

const manifest = JSON.stringify({
  name: 'profile',
  private: true,
  dependencies: { dshmarket: '1.80.1', local: 'file:../local-package' }
})

function preflightWith(run: CommandRunner, tempRoot?: string) {
  return createPluginPreflight({
    invocation: { command: '/fixture/pnpm', prefixArgs: [], env: { PNPM_TEST: '1' } },
    run,
    tempRoot: tempRoot ?? root()
  })
}

describe('plugin preflight', () => {
  it('resolves the target on a profile copy without touching the real files', async () => {
    const dir = profile({ 'package.json': manifest, 'pnpm-lock.yaml': 'lockfileVersion: 9' })
    const tempRoot = root()
    let seen: { command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv } | null =
      null
    let copiedManifest: Record<string, unknown> | null = null
    const run: CommandRunner = async (command, args, options) => {
      seen = { command, args, cwd: options?.cwd, env: options?.env }
      copiedManifest = JSON.parse(
        readFileSync(join(options!.cwd!, 'package.json'), 'utf8')
      ) as Record<string, unknown>
      return { code: 0, stdout: 'Done in 120ms', stderr: '' }
    }
    const before = readFileSync(join(dir, 'package.json'), 'utf8')
    await preflightWith(
      run,
      tempRoot
    )({
      profileDir: dir,
      spec: 'dshmarket@1.83.0',
      registry: 'https://registry.npmmirror.com'
    })
    expect(seen).toMatchObject({
      command: '/fixture/pnpm',
      args: [
        'add',
        'dshmarket@1.83.0',
        '--lockfile-only',
        '--ignore-scripts',
        '--reporter=append-only',
        '--registry=https://registry.npmmirror.com'
      ]
    })
    expect(seen!.cwd).not.toBe(dir)
    expect(seen!.env).toMatchObject({ PNPM_TEST: '1' })
    expect((copiedManifest!.dependencies as Record<string, string>).local).toBe(
      `file:${join(dir, '..', 'local-package')}`
    )
    expect((copiedManifest!.dependencies as Record<string, string>).dshmarket).toBe('1.80.1')
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
    expect(readdirSync(tempRoot)).toEqual([])
    expect(existsSync(seen!.cwd!)).toBe(false)
  })

  it('reports the pnpm failure and leaves the profile untouched', async () => {
    const dir = profile({ 'package.json': manifest })
    const before = readFileSync(join(dir, 'package.json'), 'utf8')
    const run: CommandRunner = vi.fn(async () => ({
      code: 1,
      stdout: '',
      stderr:
        'Error:   × adding a new package\n  ╰─▶ Failed to resolve dependency: Could not install from "missing.tgz"'
    }))
    await expect(
      preflightWith(run)({ profileDir: dir, spec: 'dshmarket@1.83.0' })
    ).rejects.toBeInstanceOf(PluginPreflightError)
    await expect(preflightWith(run)({ profileDir: dir, spec: 'dshmarket@1.83.0' })).rejects.toThrow(
      /Could not install from "missing.tgz"/
    )
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  })

  it('skips the pnpm call when the profile manifest is missing', async () => {
    const dir = root()
    const run = vi.fn<CommandRunner>()
    await expect(preflightWith(run)({ profileDir: dir, spec: 'dshmarket@1.80.1' })).rejects.toThrow(
      /package\.json is missing/
    )
    expect(run).not.toHaveBeenCalled()
  })

  it('propagates cancellation and removes the temporary copy', async () => {
    const dir = profile({ 'package.json': manifest })
    const tempRoot = root()
    const controller = new AbortController()
    const run: CommandRunner = async () => {
      controller.abort()
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
    await expect(
      preflightWith(
        run,
        tempRoot
      )({
        profileDir: dir,
        spec: 'dshmarket@1.80.1',
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(readdirSync(tempRoot)).toEqual([])
  })

  it('omits the registry flag when no registry is requested', async () => {
    const dir = profile({ 'package.json': manifest })
    const run = vi.fn<CommandRunner>(async () => ({ code: 0, stdout: '', stderr: '' }))
    await preflightWith(run)({ profileDir: dir, spec: 'dshmarket@1.80.1' })
    expect(run.mock.calls[0]?.[1].some((argument) => argument.startsWith('--registry='))).toBe(
      false
    )
  })
})
