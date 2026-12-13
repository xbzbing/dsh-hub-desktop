/** 升级前的依赖解析预检：在 profile 清单副本上重放 add，失败只追加一份操作日志，不改清单与锁文件。 */
import { existsSync, realpathSync } from 'node:fs'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { redactLine, redactSecret } from '@shared/redact'
import { localDay } from '../rotating-log'
import type { CommandRunner } from './exec-file'
import type { PnpmInvocation } from './pnpm-invocation'

/**
 * 预检失败分类：决定给用户的原因与处置建议。
 * - `missing-version`：某依赖在所选 registry 上不存在（常见于镜像未同步）
 * - `supply-chain`：发布年龄等供应链校验未通过（依赖刚发布或镜像元数据滞后）
 * - `network`：依赖获取过程中的网络失败（可能涉及 registry 或其它依赖源）
 * - `unknown`：其余，回退展示 pnpm 输出尾部
 */
export type PreflightFailureKind = 'missing-version' | 'supply-chain' | 'network' | 'unknown'

export interface PreflightFailure {
  kind: PreflightFailureKind
  /** 失败依赖名（`missing-version` 时提取），可能与目标插件不同。 */
  packageName?: string
  packageVersion?: string
  /** 供应链校验通过条数与总条数（`supply-chain` 时提取）。 */
  passed?: number
  total?: number
  /** pnpm 完整输出（已 redact）：写入 profile 操作日志，message 只保留可读尾部。 */
  raw: string
  /** 目标插件规格，例如 `dshmarket@1.83.0`。 */
  spec: string
}

/** 预检失败只描述解析原因；调用方据此拒绝升级且不改动现有版本。 */
export class PluginPreflightError extends Error {
  readonly failure: PreflightFailure
  constructor(message: string, failure: PreflightFailure) {
    super(message)
    this.name = 'PluginPreflightError'
    this.failure = failure
  }
}

const MISSING_VERSION_PATTERN = /No matching version found for (@[^/\s]+\/[^\s@]+|[^@\s]+)@(\S+)/
const SUPPLY_CHAIN_PATTERN = /Lockfile failed supply-chain policy check \((\d+)\/(\d+)/
const NETWORK_PATTERN =
  /(RESOLVING_NPM_RESOLVER_NETWORK_ERROR|\bfetch failed\b|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo)/

/** 从 pnpm 输出判定失败类别；先匹配更具体的解析失败（可能与供应链校验同批出现）。 */
function classifyPreflightFailure(
  text: string
): Pick<PreflightFailure, 'kind' | 'packageName' | 'packageVersion' | 'passed' | 'total'> {
  const missing = MISSING_VERSION_PATTERN.exec(text)
  if (missing)
    return {
      kind: 'missing-version',
      packageName: missing[1],
      packageVersion: missing[2]
    }
  const chain = SUPPLY_CHAIN_PATTERN.exec(text)
  if (chain) return { kind: 'supply-chain', passed: Number(chain[1]), total: Number(chain[2]) }
  if (NETWORK_PATTERN.test(text)) return { kind: 'network' }
  return { kind: 'unknown' }
}

/**
 * 预检失败的 pnpm 原文并入 dsh 插件操作日志（`plugin-operations.<day>.log`，
 * 与 operation 目录归并文件同名同目录，受同一保留期管理）；写日志失败不影响预检结论。
 */
async function appendFailureLog(profileDir: string, raw: string): Promise<void> {
  try {
    const logsDir = join(profileDir, '.plugin-manager', 'logs')
    await mkdir(logsDir, { recursive: true })
    const now = new Date()
    const dayFile = join(logsDir, `plugin-operations.${localDay(now)}.log`)
    const header = `===== dsh-hub-preflight @ ${now.toISOString()} =====\n`
    const body = raw.endsWith('\n') ? raw : `${raw}\n`
    await appendFile(dayFile, header + body, { mode: 0o600 })
  } catch {
    /* 日志失败不影响升级决策 */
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
 * `--lockfile-only --ignore-scripts`。临时目录用完即删；失败时额外向 profile 的
 * `.plugin-manager/logs` 追加一份 pnpm 原文日志，清单与锁文件始终不改。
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
    if (!existsSync(manifestPath))
      throw new PluginPreflightError('profile package.json is missing', {
        kind: 'unknown',
        raw: '',
        spec: request.spec
      })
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
        '--pm-on-fail=ignore',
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
        const raw = redactSecret(redactLine(error instanceof Error ? error.message : String(error)))
        await appendFailureLog(profileDir, raw)
        throw new PluginPreflightError(redactLine(raw), {
          ...classifyPreflightFailure(raw),
          raw,
          spec: request.spec
        })
      }
      if (result.code !== 0) {
        const raw = redactSecret(redactLine(`${result.stderr}\n${result.stdout}`)).trim()
        await appendFailureLog(profileDir, raw)
        throw new PluginPreflightError(
          failureDetail(result.stdout, result.stderr) || `pnpm exited ${result.code}`,
          {
            ...classifyPreflightFailure(raw),
            raw,
            spec: request.spec
          }
        )
      }
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
