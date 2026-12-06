/** 升级前的只读依赖解析预检：在 profile 清单副本上重放 add，失败不动真实文件。 */
import { existsSync, realpathSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { redactLine, redactSecret } from '@shared/redact'
import type { CommandRunner } from './exec-file'
import type { PnpmInvocation } from './pnpm-invocation'

/** 预检失败只描述解析原因；调用方据此拒绝升级且不改动现有版本。 */
export class PluginPreflightError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PluginPreflightError'
  }
}

const PROFILE_FILES = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'] as const
const LOCAL_SPEC = /^(file|link):(.*)$/
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

/** 相对 file:/link: 依赖按原 profile 解析；副本位于临时目录，不改写会指错位置。 */
function absolutizeLocalSpecs(manifest: Record<string, unknown>, profileDir: string): void {
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = manifest[field]
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue
    for (const [name, value] of Object.entries(dependencies as Record<string, unknown>)) {
      if (typeof value !== 'string') continue
      const match = LOCAL_SPEC.exec(value)
      if (!match) continue
      const target = match[2]
      if (!target || isAbsolute(target) || /^[a-zA-Z]:[\\/]/.test(target)) continue
      ;(dependencies as Record<string, string>)[name] = `${match[1]}:${resolve(profileDir, target)}`
    }
  }
}

function failureDetail(stdout: string, stderr: string): string {
  const text = redactSecret(redactLine(`${stderr}\n${stdout}`)).trim()
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const tail = lines.slice(-8).join('\n')
  return tail.length > 600 ? `…${tail.slice(-600)}` : tail
}

export interface PluginPreflightRequest {
  profileDir: string
  /** 精确目标规格，例如 `dshmarket@1.80.1`。 */
  spec: string
  registry?: string | null
  signal?: AbortSignal
}

/**
 * 复制 package.json、workspace 与 lockfile 到私有临时目录，追加目标包后只解析不落盘：
 * `--lockfile-only --ignore-scripts`。成功后临时目录删除，真实 profile 一个字节都不改。
 */
export function createPluginPreflight(options: {
  invocation: PnpmInvocation
  run: CommandRunner
  timeoutMs?: number
  tempRoot?: string
}) {
  const timeoutMs = options.timeoutMs ?? 60_000
  return async function preflight(request: PluginPreflightRequest): Promise<void> {
    const profileDir = request.profileDir
    const manifestPath = join(profileDir, 'package.json')
    if (!existsSync(manifestPath)) throw new PluginPreflightError('profile package.json is missing')
    const root = realpathSync(options.tempRoot ?? tmpdir())
    const directory = await mkdtemp(join(root, 'dsh-hub-preflight-'))
    try {
      for (const file of PROFILE_FILES) {
        const source = join(profileDir, file)
        if (existsSync(source)) await copyFile(source, join(directory, file))
      }
      const manifest = JSON.parse(
        await readFile(join(directory, 'package.json'), 'utf8')
      ) as Record<string, unknown>
      absolutizeLocalSpecs(manifest, profileDir)
      await writeFile(join(directory, 'package.json'), JSON.stringify(manifest, null, 2))
      const args = [
        ...options.invocation.prefixArgs,
        'add',
        request.spec,
        '--lockfile-only',
        '--ignore-scripts',
        '--reporter=append-only'
      ]
      if (request.registry) args.push(`--registry=${request.registry}`)
      let result
      try {
        result = await options.run(options.invocation.command, args, {
          cwd: directory,
          env: { ...process.env, ...options.invocation.env },
          timeoutMs,
          ...(request.signal ? { signal: request.signal } : {})
        })
      } catch (error) {
        if (request.signal?.aborted || (error as Error)?.name === 'AbortError') throw error
        throw new PluginPreflightError(
          redactSecret(redactLine(error instanceof Error ? error.message : String(error)))
        )
      }
      if (result.code !== 0) {
        throw new PluginPreflightError(
          failureDetail(result.stdout, result.stderr) || `pnpm exited ${result.code}`
        )
      }
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
