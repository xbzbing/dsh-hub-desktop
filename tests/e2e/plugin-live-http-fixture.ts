import { resolve } from 'node:path'

interface HttpFixtureOptions {
  root: string
  manifest: Record<string, unknown>
}

/** 函数序列化到 fake bin；依赖显式传入，不捕获测试进程的状态。 */
function startLiveHttpFixture(
  options: HttpFixtureOptions,
  fs: typeof import('node:fs'),
  path: typeof import('node:path'),
  http: typeof import('node:http'),
  crypto: typeof import('node:crypto')
): void {
  const root = fs.realpathSync(options.root)
  const args = process.argv.slice(2)
  const profile = args[args.indexOf('--profile') + 1] || 'web'
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw new Error('Unsafe fixture profile')

  function safe(target: string): string {
    const resolved = path.resolve(target)
    if (!resolved.startsWith(root + path.sep)) throw new Error('Path outside fixture root')
    let parent = resolved
    while (!fs.existsSync(parent)) parent = path.dirname(parent)
    if (!fs.realpathSync(parent).startsWith(root + path.sep) && parent !== root)
      throw new Error('Symlink outside fixture root')
    return resolved
  }

  const home = safe(process.env.DSH_HOME || '')
  if (path.dirname(home) !== path.join(root, 'homes')) throw new Error('Unowned fixture home')
  const dir = safe(path.join(home, 'profiles', profile))
  const packageFile = safe(path.join(dir, 'package.json'))
  const runtimeLog = safe(path.join(root, 'plugin-runtime.jsonl'))
  const rpcLog = safe(path.join(root, 'plugin-live-rpc.jsonl'))
  const mutationLog = safe(path.join(root, 'plugin-mutations.jsonl'))
  const delayFile = safe(path.join(root, 'plugin-delay.json'))
  const knownNames = new Set(['demo-plugin', 'other-plugin', 'new-plugin', 'local-plugin'])
  const versions = new Set(['1.0.0', '1.0.9', '1.0.10', '1.1.0', '1.2.0', '0.1.99'])
  const application = process.env.DSH_E2E_PLUGIN_LIVE_APPLICATION || 'applied'
  if (!['applied', 'restart-required', 'overridden'].includes(application))
    throw new Error('Unsupported fixture application')
  const exemptions: Record<string, unknown>[] = []
  const rpcIds = new Set<string>()

  function mutationDelay(fallback: number): number {
    try {
      const control = JSON.parse(fs.readFileSync(delayFile, 'utf8'))
      if (Object.hasOwn(control, 'mutation')) {
        const delay = Number(control.mutation)
        if (Number.isFinite(delay) && delay >= 0) return delay
      }
    } catch {
      // 控制文件不可读时保留已有等待，不提前放行操作。
    }
    return fallback
  }

  /** 变更屏障由隔离控制文件放行；读到未写完的文件时保留已有等待。 */
  async function waitForMutation(): Promise<void> {
    const delay = mutationDelay(Number(process.env.DSH_E2E_PLUGIN_MUTATION_DELAY_MS || '0'))
    if (delay <= 0) return
    const deadline = Date.now() + delay
    while (Date.now() < deadline && mutationDelay(delay) > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())))
    }
  }

  function readProfile() {
    const value = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as {
      name: string
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    if (value.name !== 'dsh-profile-web' || !Array.isArray(value.dsh?.profile?.bundles))
      throw new Error('Unowned fixture profile')
    return value
  }
  readProfile()

  function identity(name: unknown, version?: unknown): asserts name is string {
    if (
      typeof name !== 'string' ||
      !knownNames.has(name) ||
      (version !== undefined && (typeof version !== 'string' || !versions.has(version)))
    )
      throw new Error('Unknown fixture identity')
  }
  function inventory() {
    const state = readProfile()
    return Object.keys(state.dependencies).flatMap((name) => {
      if (!knownNames.has(name)) return []
      const manifest = JSON.parse(
        fs.readFileSync(safe(path.join(dir, 'node_modules', name, 'package.json')), 'utf8')
      )
      if (manifest.name !== name || !manifest.dsh?.bundle)
        throw new Error('Unowned fixture package')
      return [
        {
          name,
          version: manifest.version,
          installed: true,
          enabled: state.dsh.profile.bundles.includes(name)
        }
      ]
    })
  }
  function change(name: string, stage: string, version?: string, enabled?: boolean) {
    return {
      changed: true,
      application,
      stage,
      target: version ? `${name}@${version}` : name,
      bundle: name,
      ...(version ? { version } : {}),
      ...(enabled !== undefined ? { enabled } : {})
    }
  }
  function mutate(name: string, version: string | undefined, enabled: boolean, registry?: string) {
    identity(name, version)
    const state = readProfile()
    const target = safe(path.join(dir, 'node_modules', name))
    if (fs.existsSync(target)) {
      const owned = JSON.parse(fs.readFileSync(safe(path.join(target, 'package.json')), 'utf8'))
      if (owned.name !== name || !owned.dsh?.bundle) throw new Error('Unowned fixture package')
    }
    const logArgs = version ? [`${name}@${version}`, '--save-exact'] : [name]
    if (registry) logArgs.push('--registry', registry)
    fs.appendFileSync(
      mutationLog,
      JSON.stringify({ cmd: version ? 'add' : 'remove', args: logArgs }) + '\n'
    )
    if (version) {
      if (process.env.DSH_E2E_PLUGIN_FAIL_VERSION === version)
        throw new Error('Fixture installation failure')
      state.dependencies[name] = version
      fs.mkdirSync(target, { recursive: true })
      fs.writeFileSync(
        safe(path.join(target, 'package.json')),
        JSON.stringify({ ...options.manifest, name, version })
      )
    } else {
      delete state.dependencies[name]
      fs.rmSync(target, { recursive: true, force: true })
    }
    state.dsh.profile.bundles = state.dsh.profile.bundles.filter((item) => item !== name)
    if (version && enabled) state.dsh.profile.bundles.push(name)
    fs.writeFileSync(packageFile, JSON.stringify(state))
  }
  function invoke(method: string, named: Record<string, unknown>) {
    const fields: Record<string, string[]> = {
      listBundles: [],
      listVersionExemptions: [],
      installBundle: ['spec', 'options'],
      updateBundle: ['name', 'version', 'options'],
      removeBundle: ['name'],
      setBundleEnabled: ['name', 'enabled'],
      setVersionExemption: ['packageVersion', 'runtimeVersion', 'enabled', 'acceptRisk']
    }
    if (Object.keys(named).some((key) => !fields[method]?.includes(key)))
      throw new Error('Unexpected fixture argument')
    const opts = (named.options || {}) as Record<string, unknown>
    if (
      Object.keys(opts).some(
        (key) => !['enabled', 'saveExact', 'expected', 'registry', 'requestId'].includes(key)
      ) ||
      (opts.registry !== undefined &&
        !['https://registry.npmjs.org', 'https://registry.npmmirror.com'].includes(
          opts.registry as string
        ))
    )
      throw new Error('Unexpected fixture installation option')
    if (
      opts.expected &&
      Object.keys(opts.expected).some((key) => !['name', 'version'].includes(key))
    )
      throw new Error('Unexpected fixture identity field')
    if (method === 'listBundles') return inventory()
    if (method === 'listVersionExemptions') return exemptions
    if (method === 'setVersionExemption') {
      const spec = String(named.packageVersion)
      const at = spec.lastIndexOf('@')
      identity(spec.slice(0, at), spec.slice(at + 1))
      if (
        named.runtimeVersion !== '0.1.7-rc.2' ||
        typeof named.enabled !== 'boolean' ||
        (named.enabled && named.acceptRisk !== true)
      )
        throw new Error('Invalid exemption')
      exemptions.push(named)
      return change(spec.slice(0, at), 'enable', spec.slice(at + 1))
    }
    if (method === 'installBundle') {
      const spec = String(named.spec)
      const at = spec.lastIndexOf('@')
      const name = at > 0 ? spec.slice(0, at) : spec
      const version = at > 0 ? spec.slice(at + 1) : '1.1.0'
      identity(name, version)
      const expected = opts.expected as { name: string; version: string } | undefined
      if (
        (expected && (expected.name !== name || expected.version !== version)) ||
        opts.saveExact !== true ||
        typeof opts.enabled !== 'boolean' ||
        typeof opts.requestId !== 'string'
      )
        throw new Error('Invalid exact installation')
      mutate(name, version, opts.enabled, opts.registry as string)
      return change(name, 'install', version, opts.enabled)
    }
    identity(named.name, method === 'updateBundle' ? named.version : undefined)
    const name = named.name
    const before = inventory().find((item) => item.name === name)
    if (!before) throw new Error('Missing fixture package')
    if (method === 'updateBundle') {
      if (typeof opts.requestId !== 'string') throw new Error('Missing request identity')
      const version = named.version as string
      mutate(name, undefined, false)
      mutate(name, version, before.enabled, opts.registry as string)
      return {
        from: before.version,
        to: version,
        step: 'install',
        result: change(name, 'install', version, before.enabled)
      }
    }
    if (method === 'setBundleEnabled') {
      if (typeof named.enabled !== 'boolean') throw new Error('Invalid enabled flag')
      const state = readProfile()
      state.dsh.profile.bundles = state.dsh.profile.bundles.filter((item) => item !== name)
      if (named.enabled) state.dsh.profile.bundles.push(name)
      fs.writeFileSync(packageFile, JSON.stringify(state))
      return change(name, 'enable', before.version, named.enabled)
    }
    if (method === 'removeBundle') {
      mutate(name, undefined, false)
      return change(name, 'remove')
    }
    throw new Error('Unsupported fixture method')
  }

  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/') {
      if (url.searchParams.has('token')) {
        const authority = `127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
        const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url')
        response.writeHead(303, {
          location: '/',
          'set-cookie': `${name}=isolated; Path=/; HttpOnly; SameSite=Lax`
        })
      } else response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<h1>Isolated fake dsh</h1>')
      return
    }
    const endpoint = /^\/api\/pluginManager\/([a-zA-Z]+)$/.exec(url.pathname)
    const methods = [
      'listBundles',
      'installBundle',
      'updateBundle',
      'removeBundle',
      'setBundleEnabled',
      'setVersionExemption',
      'listVersionExemptions'
    ]
    if (request.method !== 'POST' || !endpoint || !methods.includes(endpoint[1]!)) {
      response.writeHead(404)
      response.end()
      return
    }
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk
      if (body.length > 256 * 1024) request.destroy()
    })
    request.on('end', async () => {
      let rpcId: string | undefined
      try {
        const message = JSON.parse(body)
        rpcId = message.rpcId
        if (
          message.type !== 'client-request' ||
          typeof rpcId !== 'string' ||
          rpcIds.has(rpcId) ||
          message.method !== `pluginManager/${endpoint[1]}` ||
          !message.payload?.args ||
          typeof message.payload.args !== 'object' ||
          Array.isArray(message.payload.args)
        )
          throw new Error('Invalid RPC envelope')
        rpcIds.add(rpcId)
        const method = endpoint[1]!
        const named = message.payload.args
        if (!method.startsWith('list')) await waitForMutation()
        const value = invoke(method, named)
        fs.appendFileSync(rpcLog, JSON.stringify({ method, args: named, result: value }) + '\n')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } })
        )
      } catch (error) {
        fs.appendFileSync(rpcLog, JSON.stringify({ method: endpoint[1], failed: true }) + '\n')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            type: 'server-response',
            rpcId,
            result: {
              ok: false,
              error: {
                code: 'fixture/rejected',
                message: error instanceof Error ? error.message : 'Fixture rejected',
                details: {}
              }
            }
          })
        )
      }
    })
  })
  server.listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1', () => {
    const port = (server.address() as import('node:net').AddressInfo).port
    fs.appendFileSync(
      runtimeLog,
      JSON.stringify({ event: 'running', pid: process.pid, port }) + '\n'
    )
    console.log(`dsh web: http://127.0.0.1:${port}/`)
  })
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    setTimeout(
      () =>
        server.close(() => {
          fs.appendFileSync(
            runtimeLog,
            JSON.stringify({ event: 'stopped', pid: process.pid }) + '\n'
          )
          process.exit(0)
        }),
      1500
    )
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

export function pluginLiveHttpFixture(root: string, manifest: Record<string, unknown>): string {
  return `;(${startLiveHttpFixture.toString()})(${JSON.stringify({ root: resolve(root), manifest })}, require('node:fs'), require('node:path'), require('node:http'), require('node:crypto'))`
}
