import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { E2E_DATA_ROOT } from './data-dir'

export const RUNTIME_FIXTURE_VERSION = '99.0.0-e2e.1'
export const BUILD_FIXTURE_NAME = 'dsh-hub-e2e-native-marker'
export const BUILD_FIXTURE_VERSION = '1.0.0-e2e.1'
export const BUILD_FIXTURE_ID = `${BUILD_FIXTURE_NAME}@${BUILD_FIXTURE_VERSION}`
const RANGED_FIXTURE_NAME = 'dsh-hub-e2e-release-age-range'

/** Only these reviewed scripts are served. They write harmless evidence inside the owned data root. */
const markerScript = [
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  'const root = fs.realpathSync(process.env.DSH_HUB_DATA_DIR)',
  "if (path.basename(path.dirname(root)) !== 'hub-data' || !/^e2e-[A-Za-z0-9_-]+$/.test(path.basename(root))) throw new Error('Not isolated')",
  `const evidence = { package: ${JSON.stringify(BUILD_FIXTURE_ID)}, nodeVersion: process.version, electronVersion: process.versions.electron ?? null, execPath: process.execPath, runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, lifecycleEvent: process.env.npm_lifecycle_event }`,
  "fs.writeFileSync(path.join(root, 'native-build-marker.json'), JSON.stringify(evidence), { flag: 'wx' })"
].join('\n')

const binScript = [
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  'const args = process.argv.slice(2)',
  `if (args.includes('--version')) { process.stdout.write(${JSON.stringify(`${RUNTIME_FIXTURE_VERSION}\n`)}); process.exit(0) }`,
  'const root = fs.realpathSync(process.env.DSH_HUB_DATA_DIR)',
  "if (path.basename(path.dirname(root)) !== 'hub-data' || !/^e2e-[A-Za-z0-9_-]+$/.test(path.basename(root))) throw new Error('Not isolated')",
  "fs.appendFileSync(path.join(root, 'runtime-entry-marker.jsonl'), JSON.stringify({ entry: __filename, args, nodeVersion: process.version, runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }) + '\\n')"
].join('\n')

/** Minimal regular-file-only ustar archive: no traversal, links, PAX or third-party package bytes. */
export function runtimeFixtureTarball(
  files: ReadonlyArray<{ path: string; data: string }>
): Buffer {
  const parts: Buffer[] = []
  for (const file of files) {
    if (
      !/^package\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/.test(file.path) ||
      file.path.split('/').some((part) => part === '.' || part === '..') ||
      Buffer.byteLength(file.path) > 99
    )
      throw new Error('Unsafe fixture tar path')
    const data = Buffer.from(file.data)
    const header = Buffer.alloc(512)
    header.write(file.path, 0, 100, 'utf8')
    header.write('0000644\0', 100, 'ascii')
    header.write('0000000\0', 108, 'ascii')
    header.write('0000000\0', 116, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
    header.write('00000000000\0', 136, 'ascii')
    header.fill(32, 148, 156)
    header.write('0', 156, 'ascii')
    header.write('ustar\0', 257, 'ascii')
    header.write('00', 263, 'ascii')
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    parts.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
}

interface FixturePackage {
  manifest: { name: string; version: string; [key: string]: unknown }
  body: Buffer
  tarPath: string
  mature?: boolean
}

function fixturePackages(): FixturePackage[] {
  const marker = {
    name: BUILD_FIXTURE_NAME,
    version: BUILD_FIXTURE_VERSION,
    scripts: { install: 'node install.cjs' }
  }
  const dsh = {
    name: '@deepseek-ai/dsh',
    version: RUNTIME_FIXTURE_VERSION,
    bin: { dsh: 'lib/bin.js' },
    dependencies: { [BUILD_FIXTURE_NAME]: BUILD_FIXTURE_VERSION, [RANGED_FIXTURE_NAME]: '^1.0.0' }
  }
  return [
    {
      manifest: marker,
      tarPath: '/tarballs/native-marker.tgz',
      body: runtimeFixtureTarball([
        { path: 'package/package.json', data: JSON.stringify(marker) },
        { path: 'package/install.cjs', data: markerScript }
      ])
    },
    {
      manifest: dsh,
      tarPath: '/tarballs/dsh.tgz',
      body: runtimeFixtureTarball([
        { path: 'package/package.json', data: JSON.stringify(dsh) },
        { path: 'package/lib/bin.js', data: binScript }
      ])
    },
    ...['1.0.0', '1.1.0'].map((version, index) => {
      const manifest = { name: RANGED_FIXTURE_NAME, version }
      return {
        manifest,
        tarPath: `/tarballs/ranged-${version}.tgz`,
        body: runtimeFixtureTarball([
          { path: 'package/package.json', data: JSON.stringify(manifest) }
        ]),
        mature: index === 0
      }
    })
  ]
}

export interface RuntimePnpmFixture {
  dataDir: string
  registry: string
  env: NodeJS.ProcessEnv
  requests: Array<{ method: string; path: string }>
  unexpectedRequests: string[]
  close(): Promise<void>
}

interface OwnedFixtureRoot {
  path: string
  validate(): Promise<void>
  remove(): Promise<void>
}

async function createOwnedFixtureRoot(base: string): Promise<OwnedFixtureRoot> {
  const path = await mkdtemp(`${base}-`)
  const identity = await lstat(path)
  const token = randomUUID()
  const ownerPath = join(path, 'runtime-pnpm-fixture-owner.json')
  async function validateIdentity(): Promise<void> {
    const info = await lstat(path)
    if (
      (await realpath(path)) !== path ||
      dirname(path) !== dirname(base) ||
      !basename(path).startsWith(`${basename(base)}-`) ||
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.dev !== identity.dev ||
      info.ino !== identity.ino ||
      info.uid !== identity.uid ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid())
    )
      throw new Error('Refuse unowned fixture cleanup')
  }
  try {
    await writeFile(ownerPath, token, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    await validateIdentity()
    await rm(path, { recursive: true })
    throw error
  }
  async function validate(): Promise<void> {
    await validateIdentity()
    const owner = await lstat(ownerPath)
    if (
      !owner.isFile() ||
      owner.isSymbolicLink() ||
      owner.nlink !== 1 ||
      owner.uid !== identity.uid ||
      (await readFile(ownerPath, 'utf8')) !== token
    )
      throw new Error('Refuse unowned fixture cleanup')
  }
  return {
    path,
    validate,
    async remove() {
      await validate()
      await rm(path, { recursive: true })
    }
  }
}

/** HTTP lives in the Playwright driver, not the app; no transport or installer is mocked. */
export async function createRuntimePnpmFixture(baseDir: string): Promise<RuntimePnpmFixture> {
  const base = resolve(baseDir)
  await mkdir(E2E_DATA_ROOT, { recursive: true })
  if (
    dirname(base) !== E2E_DATA_ROOT ||
    !/^e2e-[A-Za-z0-9_-]+$/.test(basename(base)) ||
    (await realpath(E2E_DATA_ROOT)) !== E2E_DATA_ROOT
  )
    throw new Error('Not isolated fixture root')
  const dataRoot = await createOwnedFixtureRoot(base)
  let scratchRoot: OwnedFixtureRoot | undefined
  try {
    // Chromium's Linux singleton socket must fit sun_path; only process scratch leaves hub-data.
    if (process.platform === 'linux')
      scratchRoot = await createOwnedFixtureRoot(join(await realpath('/tmp'), 'dsh-hub-ipc'))
    return await initializeRuntimePnpmFixture(dataRoot, scratchRoot)
  } catch (error) {
    await scratchRoot?.validate()
    await dataRoot.validate()
    await scratchRoot?.remove()
    await dataRoot.remove()
    throw error
  }
}

async function initializeRuntimePnpmFixture(
  dataRoot: OwnedFixtureRoot,
  scratchRoot: OwnedFixtureRoot | undefined
): Promise<RuntimePnpmFixture> {
  const dataDir = dataRoot.path
  const home = join(dataDir, 'home')
  const emptyBin = join(dataDir, 'empty-bin')
  const tempDir = scratchRoot?.path ?? join(dataDir, 'temp')
  await mkdir(home)
  await mkdir(emptyBin)
  if (!scratchRoot) await mkdir(tempDir)
  const packages = fixturePackages()
  // Keep both the runtime and its dependency inside pnpm's release-age window.
  const publishedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const matureAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const requests: RuntimePnpmFixture['requests'] = []
  const unexpectedRequests: string[] = []
  let registry = ''
  const server = createServer((req, res) => {
    let path: string
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
    } catch {
      unexpectedRequests.push('Malformed request path')
      res.writeHead(400).end()
      return
    }
    const method = req.method ?? ''
    requests.push({ method, path })
    if (!['GET', 'HEAD'].includes(method)) {
      unexpectedRequests.push(`${method} ${path}`)
      res.writeHead(405).end()
      return
    }
    const tar = packages.find((item) => item.tarPath === path)
    if (tar) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': tar.body.length
      })
      res.end(method === 'HEAD' ? undefined : tar.body)
      return
    }
    const matches = packages.filter(
      ({ manifest }) =>
        path === `/${manifest.name}` || path === `/${manifest.name}/${manifest.version}`
    )
    const pkg = matches.at(-1)
    if (!pkg) {
      unexpectedRequests.push(`${method} ${path}`)
      res
        .writeHead(404, { 'content-type': 'application/json' })
        .end('{"error":"fixture package not found"}')
      return
    }
    const versionMetadata = (item: FixturePackage) => ({
      ...item.manifest,
      _id: `${item.manifest.name}@${item.manifest.version}`,
      dist: {
        tarball: `${registry.slice(0, -1)}${item.tarPath}`,
        integrity: `sha512-${createHash('sha512').update(item.body).digest('base64')}`,
        shasum: createHash('sha1').update(item.body).digest('hex')
      }
    })
    const body = JSON.stringify(
      path.endsWith(`/${pkg.manifest.version}`)
        ? versionMetadata(pkg)
        : {
            _id: pkg.manifest.name,
            name: pkg.manifest.name,
            'dist-tags': { latest: pkg.manifest.version },
            versions: Object.fromEntries(
              matches.map((item) => [item.manifest.version, versionMetadata(item)])
            ),
            time: Object.fromEntries(
              matches.map((item) => [item.manifest.version, item.mature ? matureAt : publishedAt])
            )
          }
    )
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body)
    })
    res.end(method === 'HEAD' ? undefined : body)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback fixture address')
    registry = `http://127.0.0.1:${address.port}/`
    await writeFile(join(dataDir, 'runtime-registry.json'), JSON.stringify({ registry }), {
      flag: 'wx'
    })
  } catch (error) {
    if (server.listening) {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((closeError) => (closeError ? reject(closeError) : resolve()))
      )
    }
    throw error
  }

  const env: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(process.env)) {
    if (/^(npm_config_|pnpm_|node_|https?_proxy$|all_proxy$)/i.test(key)) env[key] = undefined
  }
  Object.assign(env, {
    DSH_HUB_E2E_RUNTIME_REGISTRY: '1',
    DSH_HUB_E2E_DECLINE_DOWNLOAD: undefined,
    DSH_HUB_E2E_LOCALE: 'zh-CN',
    DSH_HUB_NPM_REGISTRY: undefined,
    ELECTRON_RUN_AS_NODE: undefined,
    NODE: undefined,
    npm_execpath: undefined,
    npm_node_execpath: undefined,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tempDir,
    TMP: tempDir,
    TEMP: tempDir,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    ProgramFiles: join(home, 'ProgramFiles'),
    'ProgramFiles(x86)': join(home, 'ProgramFiles-x86'),
    ProgramW6432: join(home, 'ProgramW6432'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    PNPM_HOME: emptyBin,
    NVM_DIR: join(home, '.nvm'),
    VOLTA_HOME: join(home, '.volta'),
    FNM_DIR: join(home, '.fnm'),
    SHELL: join(home, 'no-login-shell'),
    PATH: emptyBin,
    npm_config_userconfig: join(home, '.npmrc'),
    npm_config_globalconfig: join(home, 'global.npmrc'),
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1'
  })
  let serverClosed = false
  return {
    dataDir,
    registry,
    env,
    requests,
    unexpectedRequests,
    async close() {
      if (!serverClosed) {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        )
        serverClosed = true
      }
      await scratchRoot?.validate()
      await dataRoot.validate()
      await scratchRoot?.remove()
      await dataRoot.remove()
    }
  }
}
