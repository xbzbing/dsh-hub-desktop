/**
 * 下载固定的原生 pnpm 与 wrapper 的 node-gyp payload，不运行上游安装脚本。
 * 只访问官方 HTTPS registry；仓库私有 tgz 缓存每次使用前重新验证固定 SRI。
 * 元数据和包体同时匹配代码中固定的 SRI，避免仅信任下载源提供的校验和。
 *
 * build/pnpm-runtime/pnpm 的外套目录不可省略：electron-builder 过滤 extraResources
 * 源根的 node_modules，pnpm/dist/node_modules 必须作为子目录完整保留。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  constants,
  closeSync,
  copyFileSync,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  chmodSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const release = JSON.parse(
  readFileSync(new URL('./pnpm-native-release.json', import.meta.url), 'utf8')
)
export const PNPM_VERSION = release.version
export const PNPM_INTEGRITY = release.wrapper.integrity
export const NODE_GYP_TAR_VERSION = release.nodeGypTarVersion
const REGISTRY = 'https://registry.npmjs.org'
const METADATA_MAX_BYTES = 1024 * 1024
const RANGE_BYTES = 6 * 1024 * 1024
const OWNER_FILE = '.dsh-hub-pnpm-owner.json'
const OWNER = 'dsh-hub-pnpm-bundle-v1'
const projectDir = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const contexts = new WeakSet()

function artifact(spec, native) {
  const packagePath = spec.name.replace('@pnpm/', '@pnpm%2f')
  const filename = spec.name.split('/').at(-1)
  return Object.freeze({
    ...spec,
    native,
    metadataUrl: `${REGISTRY}/${packagePath}/${PNPM_VERSION}`,
    tarballUrl: `${REGISTRY}/${spec.name}/-/${filename}-${PNPM_VERSION}.tgz`,
    maxBytes: (native ? 64 : 8) * 1024 * 1024
  })
}

export const WRAPPER = artifact(release.wrapper, false)
export function nativeArtifact(platform, arch) {
  const spec = release.targets[`${platform}-${arch}`]
  if (!spec) throw new Error('不支持的 pnpm 原生目标平台或架构')
  return artifact(spec, true)
}

export function parseTarget(args, platform = process.platform, arch = process.arch) {
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--') continue
    const match = /^--(platform|arch)(?:=(.+))?$/.exec(args[index])
    if (!match || seen.has(match[1])) throw new Error('只允许一次 --platform 和 --arch 参数')
    const value = match[2] ?? args[++index]
    if (!value || value.startsWith('--')) throw new Error('目标平台或架构参数缺少值')
    seen.add(match[1])
    if (match[1] === 'platform') platform = value
    else arch = value
  }
  return nativeArtifact(platform, arch)
}

/** fetch 的环境代理必须在 Node 启动时显式启用；旧版 Node 22 不支持此开关。 */
export function assertProxyPolicy(
  env = process.env,
  nodeVersion = process.versions.node,
  args = process.execArgv
) {
  const enabled =
    env.NODE_USE_ENV_PROXY === '1' ||
    args.includes('--use-env-proxy') ||
    /(?:^|\s)--use-env-proxy(?:\s|$)/.test(env.NODE_OPTIONS ?? '')
  const configured = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
  if (configured && !enabled) {
    throw new Error('环境代理需在 Node 启动时设置 NODE_USE_ENV_PROXY=1（Node 22.21+ 或 24.5+）')
  }
  const [major, minor] = nodeVersion.split('.').map(Number)
  if (enabled && !(major >= 25 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21))) {
    throw new Error('fetch 环境代理需要 Node 22.21+ 或 24.5+，请升级构建用 Node')
  }
}

async function readBounded(response, maxBytes, signal) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`官方下载失败（HTTP ${response.status}）`)
  }
  if (!response.body) throw new Error('官方下载响应缺少包体')
  const reader = response.body.getReader()
  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', onAbort, { once: true })
  const chunks = []
  let size = 0
  try {
    signal.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw new Error(`官方下载响应超过体积上限（${maxBytes} bytes）`)
      chunks.push(value)
    }
    return Buffer.concat(chunks, size)
  } finally {
    signal.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function verifyIntegrity(bytes, expected = PNPM_INTEGRITY) {
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (actual !== expected) throw new Error('pnpm 发布归档 SHA512 integrity 校验失败')
}

export async function downloadArtifact(spec, { fetchImpl = fetch, timeoutMs = 180_000 } = {}) {
  const controller = new AbortController()
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), controller.signal])
  const options = { redirect: 'error', signal }
  try {
    const metadataBytes = await readBounded(
      await fetchImpl(spec.metadataUrl, options),
      METADATA_MAX_BYTES,
      signal
    )
    const metadata = JSON.parse(metadataBytes.toString('utf8'))
    if (
      metadata?.name !== spec.name ||
      metadata.version !== PNPM_VERSION ||
      metadata.dist?.tarball !== spec.tarballUrl ||
      metadata.dist?.integrity !== spec.integrity ||
      (spec.native &&
        (metadata.os?.join() !== spec.platform || metadata.cpu?.join() !== spec.arch)) ||
      (spec.libc && metadata.libc?.join() !== spec.libc)
    ) {
      throw new Error('pnpm 官方元数据与固定版本、来源或 integrity 不一致')
    }
    if (spec.bytes > spec.maxBytes) throw new Error('固定归档超过下载体积上限')
    const bytes = spec.native
      ? Buffer.concat(
          await Promise.all(
            Array.from({ length: Math.ceil(spec.bytes / RANGE_BYTES) }, async (_, index) => {
              const start = index * RANGE_BYTES
              const end = Math.min(spec.bytes - 1, start + RANGE_BYTES - 1)
              const response = await fetchImpl(spec.tarballUrl, {
                ...options,
                headers: { Range: `bytes=${start}-${end}` }
              })
              if (
                response.status !== 206 ||
                response.headers.get('content-range') !== `bytes ${start}-${end}/${spec.bytes}`
              ) {
                await response.body?.cancel().catch(() => {})
                throw new Error('官方归档 Range 响应范围不一致')
              }
              const part = await readBounded(response, end - start + 1, signal)
              if (part.length !== end - start + 1) throw new Error('官方归档 Range 响应长度不一致')
              return part
            })
          )
        )
      : await readBounded(await fetchImpl(spec.tarballUrl, options), spec.maxBytes, signal)
    if (bytes.length !== spec.bytes) throw new Error('官方归档体积与固定版本不一致')
    verifyIntegrity(bytes, spec.integrity)
    return bytes
  } catch (error) {
    controller.abort()
    throw error
  }
}

/** tar 的名称与类型两份清单都必须通过；不接受链接、特殊文件或转义后的名称。 */
export function validateArchiveListing(namesText, typesText) {
  const names = namesText.trimEnd().split(/\r?\n/)
  const types = typesText.trimEnd().split(/\r?\n/)
  if (!namesText || names.length !== types.length || names.length > 10_000) {
    throw new Error('pnpm 归档条目清单不完整或超过上限')
  }
  for (const [index, name] of names.entries()) {
    const segments = name.replace(/\/$/, '').split('/')
    if (
      !name.startsWith('package/') ||
      !/^[a-zA-Z0-9@._+\-/]+$/.test(name) ||
      segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
      !['-', 'd'].includes(types[index][0])
    ) {
      throw new Error('pnpm 归档包含不安全路径、链接或特殊文件')
    }
  }
}

export function validateNativeMagic(bytes, target) {
  let valid = false
  if (bytes.length >= 64 && target.platform === 'darwin') {
    valid =
      bytes.readUInt32LE(0) === 0xfeedfacf &&
      bytes.readUInt32LE(4) === (target.arch === 'arm64' ? 0x0100000c : 0x01000007)
  } else if (bytes.length >= 64 && target.platform === 'win32') {
    const offset = bytes.readUInt32LE(0x3c)
    valid =
      bytes.subarray(0, 2).toString() === 'MZ' &&
      offset >= 64 &&
      offset + 6 <= bytes.length &&
      bytes.readUInt32LE(offset) === 0x00004550 &&
      bytes.readUInt16LE(offset + 4) === (target.arch === 'arm64' ? 0xaa64 : 0x8664)
  } else if (bytes.length >= 64 && target.platform === 'linux') {
    valid =
      bytes.subarray(0, 4).toString('hex') === '7f454c46' &&
      bytes[4] === 2 &&
      bytes[5] === 1 &&
      bytes.readUInt16LE(18) === 0x3e &&
      target.arch === 'x64'
  }
  if (!valid) throw new Error('pnpm 原生文件格式或架构不匹配，不能使用 shell 占位文件')
}

export function validatePnpmDirectory(directory, target) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  if (
    manifest.name !== 'pnpm' ||
    manifest.version !== PNPM_VERSION ||
    manifest.optionalDependencies?.[target.name] !== PNPM_VERSION
  ) {
    throw new Error('解包后的 pnpm 包名或版本不一致')
  }
  for (const entry of [
    'dist/node-gyp-bin/node-gyp',
    'dist/node-gyp-bin/node-gyp.cmd',
    'dist/node_modules/node-gyp/bin/node-gyp.js',
    'LICENSE',
    'THIRD-PARTY-NOTICES.md',
    'NATIVE-THIRD-PARTY-NOTICES.md'
  ]) {
    if (!lstatSync(join(directory, entry)).isFile()) {
      throw new Error(`pnpm 自包含归档缺少文件：${entry}`)
    }
  }
  const tar = JSON.parse(
    readFileSync(join(directory, 'dist/node_modules/tar/package.json'), 'utf8')
  )
  if (tar.name !== 'tar' || tar.version !== NODE_GYP_TAR_VERSION) {
    throw new Error('pnpm 随包 node-gyp 的 tar 包名或版本不一致')
  }
  const executable = join(directory, target.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
  validateNativeMagic(readFileSync(executable), target)
  if (target.platform !== 'win32' && !(lstatSync(executable).mode & 0o111)) {
    throw new Error('pnpm 原生文件缺少可执行权限')
  }
}

function existingStat(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

/** 每个现存路径段都禁止符号链接；root 是固定仓库或已登记的隔离测试目录。 */
export function assertSafePath(root, path) {
  const offset = relative(root, resolve(path))
  const parts = offset.split(sep)
  if (
    isAbsolute(offset) ||
    parts[0] === '..' ||
    resolve(path) === root ||
    parts.some((part) => part === '..')
  ) {
    throw new Error('pnpm 文件操作必须位于授权根目录内部')
  }
  let cursor = root
  for (const part of parts) {
    cursor = join(cursor, part)
    if (existingStat(cursor)?.isSymbolicLink()) throw new Error('pnpm 文件路径不允许符号链接')
  }
}

function readChecked(root, path, maxBytes = 64 * 1024 * 1024) {
  assertSafePath(root, path)
  const before = lstatSync(path)
  if (!before.isFile() || before.size > maxBytes) throw new Error('pnpm 文件类型或体积不合法')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    if (
      !opened.isFile() ||
      opened.size > maxBytes ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      throw new Error('pnpm 文件在读取前发生变化')
    }
    assertSafePath(root, path)
    const bytes = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (count === 0) throw new Error('pnpm 文件在读取时被截断')
      offset += count
    }
    if (fstatSync(fd).size !== opened.size) throw new Error('pnpm 文件在读取时发生变化')
    return bytes
  } finally {
    closeSync(fd)
  }
}

function ownerRecord(context, kind) {
  return { owner: OWNER, root: context.root, kind }
}
function assertContext(context) {
  if (!contexts.has(context)) throw new Error('pnpm 文件操作上下文未经授权')
}

/** 只用于刚刚创建、尚未交出的目录；创建时的 inode 是清理失败写入的所有权凭据。 */
function removeCreatedDirectory(context, directory, identity) {
  assertContext(context)
  assertSafePath(context.root, context.build)
  assertSafePath(context.build, directory)
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino) {
    throw new Error('pnpm 新建目录身份发生变化，拒绝清理')
  }
  rmSync(directory, { recursive: true })
}

function assertOwned(context, directory, kind) {
  assertContext(context)
  if (
    context.build !== join(context.root, 'build') ||
    context.stage !== join(context.build, 'pnpm-runtime') ||
    context.cache !== join(context.build, 'pnpm-cache')
  )
    throw new Error('pnpm 文件操作上下文不合法')
  assertSafePath(context.root, context.build)
  assertSafePath(context.build, directory)
  assertSafePath(context.root, directory)
  const directoryStat = lstatSync(directory)
  if (!directoryStat.isDirectory()) throw new Error('pnpm 自有目录类型不合法')
  if (typeof process.getuid === 'function' && directoryStat.uid !== process.getuid()) {
    throw new Error('pnpm 目录不属于当前用户')
  }
  let marker
  try {
    marker = JSON.parse(readChecked(context.root, join(directory, OWNER_FILE), 4096).toString())
  } catch {
    throw new Error('pnpm 目录缺少有效所有权，拒绝修改')
  }
  if (marker.owner !== OWNER || marker.root !== context.root || marker.kind !== kind) {
    throw new Error('pnpm 目录缺少有效所有权，拒绝修改')
  }
}

/** 外部可选 root 只用于仓库内显式登记的 e2e-pnpm-bundle-* 隔离夹具。 */
export function createContext(root = projectDir) {
  root = resolve(root)
  if (root !== projectDir) {
    assertSafePath(projectDir, root)
    if (
      dirname(root) !== join(projectDir, 'hub-data') ||
      !/^e2e-pnpm-bundle-[a-z0-9-]+$/i.test(basename(root))
    ) {
      throw new Error('pnpm 测试根目录不在允许的隔离范围')
    }
    const marker = JSON.parse(readChecked(projectDir, join(root, OWNER_FILE), 4096).toString())
    if (marker.owner !== OWNER || marker.root !== root || marker.kind !== 'test') {
      throw new Error('pnpm 测试根目录未登记所有权')
    }
  }
  root = realpathSync(root)
  const context = {
    root,
    build: join(root, 'build'),
    stage: join(root, 'build', 'pnpm-runtime'),
    cache: join(root, 'build', 'pnpm-cache')
  }
  assertSafePath(root, context.build)
  mkdirSync(context.build, { recursive: true })
  Object.freeze(context)
  contexts.add(context)
  return context
}

function createOwned(context, directory, kind) {
  assertContext(context)
  assertSafePath(context.root, directory)
  if (!existingStat(directory)) {
    mkdirSync(directory, { mode: 0o700 })
    const identity = lstatSync(directory)
    try {
      writeFileSync(join(directory, OWNER_FILE), JSON.stringify(ownerRecord(context, kind)), {
        flag: 'wx',
        mode: 0o600
      })
    } catch (error) {
      removeCreatedDirectory(context, directory, identity)
      throw error
    }
  }
  assertOwned(context, directory, kind)
}

export function validateStageOwnership(context) {
  assertContext(context)
  if (existingStat(context.stage)) assertOwned(context, context.stage, 'stage')
}

function privateWork(context, kind = 'temporary') {
  assertContext(context)
  assertSafePath(context.root, context.build)
  const path = mkdtempSync(join(context.build, '.pnpm-runtime-'))
  const identity = lstatSync(path)
  try {
    writeFileSync(join(path, OWNER_FILE), JSON.stringify(ownerRecord(context, kind)), {
      flag: 'wx',
      mode: 0o600
    })
  } catch (error) {
    removeCreatedDirectory(context, path, identity)
    throw error
  }
  return { path, kind, identity, keep: false }
}

function assertWork(context, work) {
  assertOwned(context, work.path, work.kind)
  const stat = lstatSync(work.path)
  if (stat.dev !== work.identity.dev || stat.ino !== work.identity.ino)
    throw new Error('pnpm 临时目录身份发生变化')
}

function removeWork(context, work) {
  if (!work || work.keep || !existingStat(work.path)) return
  assertWork(context, work)
  rmSync(work.path, { recursive: true })
}

export function cachePath(context, spec) {
  assertContext(context)
  if (!/^(pnpm|@pnpm\/exe\.(darwin|win32|linux)-(arm64|x64))$/.test(spec.name))
    throw new Error('pnpm 缓存包名不在固定白名单')
  const pin = createHash('sha256').update(spec.integrity).digest('hex')
  return join(context.cache, `${spec.name.replace(/[@/]/g, '-')}-${PNPM_VERSION}-${pin}.tgz`)
}

export async function loadArtifact(context, spec, options = {}) {
  createOwned(context, context.cache, 'cache')
  const destination = cachePath(context, spec)
  assertSafePath(context.root, destination)
  const log = options.log ?? console.log
  if (existingStat(destination)) {
    const bytes = readChecked(context.root, destination, spec.maxBytes)
    verifyIntegrity(bytes, spec.integrity)
    if (bytes.length !== spec.bytes) throw new Error('pnpm 缓存归档体积不一致')
    log(`[bundle-pnpm] 缓存命中并已重新验证 SHA512：${spec.name}@${PNPM_VERSION}`)
    return bytes
  }
  const bytes = await downloadArtifact(spec, options)
  const work = privateWork(context)
  try {
    const temporary = join(work.path, 'archive.tgz')
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
    assertWork(context, work)
    assertSafePath(context.root, temporary)
    assertOwned(context, context.cache, 'cache')
    assertSafePath(context.root, destination)
    if (existingStat(destination)) {
      verifyIntegrity(readChecked(context.root, destination, spec.maxBytes), spec.integrity)
    } else {
      renameSync(temporary, destination)
    }
    log(`[bundle-pnpm] 已下载、验证并缓存：${spec.name}@${PNPM_VERSION}`)
    return bytes
  } finally {
    removeWork(context, work)
  }
}

function unpack(context, work, label, bytes) {
  const archive = join(work.path, `${label}.tgz`)
  const directory = join(work.path, label)
  writeFileSync(archive, bytes, { flag: 'wx', mode: 0o600 })
  mkdirSync(directory)
  const tar =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : '/usr/bin/tar'
  const options = {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', TAR_OPTIONS: undefined }
  }
  assertOwned(context, work.path, work.kind)
  validateArchiveListing(
    execFileSync(tar, ['-tzf', archive], options),
    execFileSync(tar, ['-tvzf', archive], options)
  )
  execFileSync(tar, ['-xzf', archive, '-C', directory], options)
  return join(directory, 'package')
}

function releaseLock(context, lock, identity) {
  const stat = lstatSync(lock)
  if (stat.dev !== identity.dev || stat.ino !== identity.ino)
    throw new Error('pnpm staging 锁身份发生变化')
  const marker = JSON.parse(readChecked(context.root, lock, 4096).toString())
  if (marker.owner !== OWNER || marker.root !== context.root || marker.kind !== 'lock') {
    throw new Error('pnpm staging 锁不属于本次操作')
  }
  rmSync(lock)
}

function publish(context, work, ready) {
  const lock = join(context.build, '.pnpm-runtime.lock')
  assertSafePath(context.root, lock)
  const fd = openSync(lock, 'wx', 0o600)
  const identity = fstatSync(fd)
  let writeError
  try {
    writeFileSync(fd, JSON.stringify(ownerRecord(context, 'lock')))
  } catch (error) {
    writeError = error
  } finally {
    closeSync(fd)
  }
  if (writeError) {
    assertSafePath(context.root, lock)
    const stat = lstatSync(lock)
    if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) {
      throw new Error('pnpm 新建锁身份发生变化，拒绝清理', { cause: writeError })
    }
    rmSync(lock)
    throw writeError
  }
  try {
    validateStageOwnership(context)
    const previous = join(work.path, 'previous')
    assertWork(context, work)
    assertSafePath(context.root, previous)
    const hadPrevious = Boolean(existingStat(context.stage))
    if (hadPrevious) renameSync(context.stage, previous)
    try {
      assertWork(context, ready)
      assertSafePath(context.root, context.stage)
      renameSync(ready.path, context.stage)
    } catch (error) {
      if (hadPrevious) {
        try {
          assertOwned(context, previous, 'stage')
          if (existingStat(context.stage))
            throw new Error('pnpm staging 已被其它进程占用', { cause: error })
          renameSync(previous, context.stage)
        } catch (restoreError) {
          work.keep = true
          throw new Error(`pnpm staging 回滚失败；保留自有备份：${previous}`, {
            cause: restoreError
          })
        }
      }
      throw error
    }
  } finally {
    releaseLock(context, lock, identity)
  }
}

export function stagePnpmArchives(wrapperBytes, nativeBytes, target, context = createContext()) {
  target = nativeArtifact(target.platform, target.arch)
  verifyIntegrity(wrapperBytes, WRAPPER.integrity)
  verifyIntegrity(nativeBytes, target.integrity)
  validateStageOwnership(context)
  const work = privateWork(context)
  let ready
  try {
    const wrapper = unpack(context, work, 'wrapper', wrapperBytes)
    const native = unpack(context, work, 'native', nativeBytes)
    const manifest = JSON.parse(
      readChecked(context.root, join(native, 'package.json'), 4096).toString()
    )
    if (
      manifest.name !== target.name ||
      manifest.version !== PNPM_VERSION ||
      manifest.os?.join() !== target.platform ||
      manifest.cpu?.join() !== target.arch ||
      (target.libc && manifest.libc?.join() !== target.libc)
    ) {
      throw new Error('pnpm 原生归档 manifest 与目标不一致')
    }
    const filename = target.platform === 'win32' ? 'pnpm.exe' : 'pnpm'
    const executable = readChecked(context.root, join(native, filename))
    validateNativeMagic(executable, target)
    ready = privateWork(context, 'stage')
    const directory = join(ready.path, 'pnpm')
    cpSync(wrapper, directory, { recursive: true })
    copyFileSync(join(native, filename), join(directory, filename))
    if (target.platform !== 'win32') chmodSync(join(directory, filename), 0o755)
    copyFileSync(join(native, 'LICENSE'), join(directory, 'LICENSE'))
    copyFileSync(
      join(native, 'THIRD-PARTY-NOTICES.md'),
      join(directory, 'NATIVE-THIRD-PARTY-NOTICES.md')
    )
    validatePnpmDirectory(directory, target)
    if (!readChecked(context.root, join(directory, filename)).equals(executable))
      throw new Error('复制后的 pnpm 原生文件不一致')
    publish(context, work, ready)
    return join(context.stage, 'pnpm', filename)
  } finally {
    removeWork(context, ready)
    removeWork(context, work)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assertProxyPolicy()
    const target = parseTarget(process.argv.slice(2))
    const context = createContext()
    validateStageOwnership(context)
    const wrapperBytes = await loadArtifact(context, WRAPPER)
    const nativeBytes = await loadArtifact(context, target)
    const executable = stagePnpmArchives(wrapperBytes, nativeBytes, target, context)
    console.log(
      `[bundle-pnpm] 已校验并复制原生 pnpm@${PNPM_VERSION} (${target.platform}-${target.arch}) → ${executable}`
    )
  } catch (error) {
    console.error(`[bundle-pnpm] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
