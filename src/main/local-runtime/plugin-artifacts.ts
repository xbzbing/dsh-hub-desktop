/** 主进程准备已验证的 npm 包体；不写 profile、不执行包或安装脚本。 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { PluginRegistryOption } from '@shared/contracts'
import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'
import {
  verifyArtifactIntegrity,
  verifyArtifactStructure,
  type PluginSecurityChecker
} from './plugin-security'
import { SECURITY_LIMITS } from './plugin-security/limits'
import { SecurityFetchError, type SecurityFetcher } from './plugin-security/net'
import { allowedTarballUrl, fetchVersionManifest, registryBase } from './plugin-security/registry'
import {
  createRegistryArtifactFetcher,
  RegistryArtifactFetchError
} from './plugin-registry-fetcher'

export interface PluginArtifactInput {
  name: string
  version: string
  registry: PluginRegistryOption
  signal?: AbortSignal
}

export interface PreparedPluginArtifact {
  path: string
  integrity: string
  dispose: () => Promise<void>
}

export interface PluginArtifactPreparer {
  prepare(input: PluginArtifactInput): Promise<PreparedPluginArtifact>
}

export interface PluginArtifactPreparerOptions {
  dataRoot: string
  checker?: PluginSecurityChecker
  fetcher?: SecurityFetcher
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const OWNER_MARKER = '.owner'

/** 取数失败属于准备区 I/O；不把上游 URL、凭据或原始异常带进操作回执。 */
function rethrowFetchFailure(error: unknown, resource: 'metadata' | 'tarball'): never {
  if (!(error instanceof SecurityFetchError)) throw error
  const reason = error instanceof RegistryArtifactFetchError ? error.reason : error.code
  const reasonKeys = {
    network: 'main.plugin.artifact.fetchNetwork',
    timeout: 'main.plugin.artifact.fetchTimeout',
    redirect: 'main.plugin.artifact.fetchRedirect',
    http: 'main.plugin.artifact.fetchHttp',
    'too-large': 'main.plugin.artifact.responseTooLarge',
    parse: 'main.plugin.artifact.metadataParseFailed',
    read: 'main.plugin.artifact.fetchRead'
  } as const
  throw new InstanceStoreError(
    'io-error',
    pluginMessage('main.plugin.artifact.fetchFailed', {
      resource: pluginMessage(
        resource === 'metadata'
          ? 'main.plugin.artifact.fetchMetadata'
          : 'main.plugin.artifact.fetchTarball'
      ),
      reason: pluginMessage(reasonKeys[reason], {
        status: error.status ?? '?'
      })
    })
  )
}

function checkSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true)
    throw new DOMException(pluginMessage('main.plugin.artifact.cancelled'), 'AbortError')
}

function isChild(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

/** 路径只由可信 dataRoot 和 mkdtemp 生成；renderer 无法指定包体路径。 */
export function createPluginArtifactPreparer(
  options: PluginArtifactPreparerOptions
): PluginArtifactPreparer {
  const dataRoot = resolve(options.dataRoot)

  return {
    async prepare(input) {
      checkSignal(input.signal)
      if (!PACKAGE_NAME.test(input.name) || !EXACT_VERSION.test(input.version)) {
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.artifact.invalidTarget')
        )
      }
      const fetcher = options.fetcher ?? createRegistryArtifactFetcher(input.registry)
      const manifest = await fetchVersionManifest(
        fetcher,
        input.registry,
        input.name,
        input.version
      )
        .catch((error: unknown) => rethrowFetchFailure(error, 'metadata'))
        .finally(() => checkSignal(input.signal))
      checkSignal(input.signal)
      if (manifest.name !== input.name || manifest.version !== input.version) {
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.artifact.metadataMismatch')
        )
      }
      const url = allowedTarballUrl(manifest.dist.tarball, input.registry)
      if (url === null || new URL(url).origin !== new URL(registryBase(input.registry)).origin) {
        throw new InstanceStoreError(
          'invalid-input',
          pluginMessage('main.plugin.artifact.registryMismatch')
        )
      }
      const cached = options.checker?.peekArtifact?.(
        `${input.name}@${input.version}`,
        input.registry
      )
      // FetchOptions 没有外部 signal；取消只能在取数前后观察，不能宣称已中断网络请求。
      checkSignal(input.signal)
      const bytes =
        cached?.bytes ??
        (await fetcher
          .fetchBytes(url, {
            timeoutMs: SECURITY_LIMITS.requestTimeoutMs,
            maxBytes: SECURITY_LIMITS.maxTarballBytes
          })
          .catch((error: unknown) => rethrowFetchFailure(error, 'tarball'))
          .finally(() => checkSignal(input.signal)))
      checkSignal(input.signal)
      let integrity: string
      try {
        integrity = verifyArtifactIntegrity(bytes, manifest.dist)
        verifyArtifactStructure(bytes, input.name, input.version)
      } catch (error) {
        throw new InstanceStoreError(
          'invalid-input',
          error instanceof Error
            ? error.message
            : pluginMessage('main.plugin.artifact.verificationFailed')
        )
      }
      checkSignal(input.signal)

      await fs.mkdir(dataRoot, { recursive: true })
      const realDataRoot = await fs.realpath(dataRoot)
      const root = join(realDataRoot, 'plugin-artifacts')
      await fs.mkdir(root, { recursive: true, mode: 0o700 })
      const rootStat = await fs.lstat(root)
      if (
        !rootStat.isDirectory() ||
        rootStat.isSymbolicLink() ||
        (await fs.realpath(root)) !== root
      ) {
        throw new InstanceStoreError('io-error', pluginMessage('main.plugin.artifact.unsafeRoot'))
      }
      await fs.chmod(root, 0o700)
      checkSignal(input.signal)
      const directory = await fs.mkdtemp(join(root, 'prepared-'))
      await fs.chmod(directory, 0o700)
      const ownedStat = await fs.lstat(directory)
      const owner = randomUUID()
      const marker = join(directory, OWNER_MARKER)
      await fs.writeFile(marker, owner, { flag: 'wx', mode: 0o600 })
      let disposed = false
      let disposing: Promise<void> | null = null
      const dispose = (): Promise<void> => {
        if (disposed) return Promise.resolve()
        if (disposing !== null) return disposing
        disposing = (async () => {
          const [currentRoot, currentDirectory, currentStat, markerStat] = await Promise.all([
            fs.realpath(root),
            fs.realpath(directory),
            fs.lstat(directory),
            fs.lstat(marker)
          ])
          if (
            currentRoot !== root ||
            currentDirectory !== directory ||
            !isChild(root, currentDirectory) ||
            !currentStat.isDirectory() ||
            currentStat.isSymbolicLink() ||
            currentStat.dev !== ownedStat.dev ||
            currentStat.ino !== ownedStat.ino ||
            currentStat.uid !== ownedStat.uid ||
            !markerStat.isFile() ||
            markerStat.isSymbolicLink() ||
            markerStat.size !== Buffer.byteLength(owner) ||
            markerStat.uid !== ownedStat.uid ||
            (await fs.readFile(marker, 'utf8')) !== owner
          ) {
            throw new InstanceStoreError('io-error', pluginMessage('main.plugin.artifact.notOwned'))
          }
          await fs.rm(currentDirectory, { recursive: true, force: true })
          disposed = true
        })().finally(() => {
          disposing = null
        })
        return disposing
      }
      const path = join(directory, 'package.tgz')
      try {
        checkSignal(input.signal)
        await fs.writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
        checkSignal(input.signal)
        return { path, integrity, dispose }
      } catch (error) {
        await dispose()
        throw error
      }
    }
  }
}
