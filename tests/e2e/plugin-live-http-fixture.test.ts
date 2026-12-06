import { EventEmitter } from 'node:events'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pluginLiveHttpFixture } from './plugin-live-http-fixture'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

/** 执行生成的 fake bin，但文件、HTTP 服务和进程全部留在内存中。 */
function fixture(fallback = '0') {
  const root = path.resolve('hub-data/e2e-live-barrier-unit')
  const home = path.join(root, 'homes', 'instance')
  const packageFile = path.join(home, 'profiles', 'web', 'package.json')
  const delayFile = path.join(root, 'plugin-delay.json')
  const manifest = { name: 'demo-plugin', version: '1.0.0', dsh: { bundle: {} } }
  const files = new Map([
    [
      packageFile,
      JSON.stringify({
        name: 'dsh-profile-web',
        dependencies: { 'demo-plugin': '1.0.0' },
        dsh: { profile: { bundles: ['demo-plugin'] } }
      })
    ],
    [
      path.join(path.dirname(packageFile), 'node_modules', 'demo-plugin', 'package.json'),
      JSON.stringify(manifest)
    ]
  ])
  const fs = {
    realpathSync: (value: string) => value,
    existsSync: () => true,
    readFileSync: (value: string) => {
      const content = files.get(value)
      if (content === undefined) throw new Error('Missing in-memory fixture file')
      return content
    },
    writeFileSync: (value: string, content: string) => files.set(value, content),
    appendFileSync: vi.fn()
  }
  let handler: (request: EventEmitter, response: object) => void
  const server = {
    listen: (_port: number, _host: string, ready: () => void) => ready(),
    address: () => ({ port: 3080 })
  }
  runInNewContext(pluginLiveHttpFixture(root, manifest), {
    require: (name: string) => {
      if (name === 'node:fs') return fs
      if (name === 'node:path') return path
      if (name === 'node:crypto') return crypto
      if (name === 'node:http') {
        return {
          createServer: (callback: typeof handler) => {
            handler = callback
            return server
          }
        }
      }
      throw new Error(`Unexpected fixture module: ${name}`)
    },
    process: {
      argv: ['node', 'fixture', '--profile', 'web', '--port', '3080'],
      env: { DSH_HOME: home, DSH_E2E_PLUGIN_MUTATION_DELAY_MS: fallback },
      on: vi.fn()
    },
    console: { log: vi.fn() },
    URL,
    Date,
    setTimeout
  })
  let sequence = 0
  const request = (method: string, args: object) => {
    const input = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: `/api/pluginManager/${method}`
    })
    const response = { writeHead: vi.fn(), end: vi.fn() }
    handler(input, response)
    input.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'client-request',
          rpcId: `request-${++sequence}`,
          method: `pluginManager/${method}`,
          payload: { args }
        })
      )
    )
    input.emit('end')
    return response
  }
  return {
    request,
    setControl: (value: string | undefined) =>
      value === undefined ? files.delete(delayFile) : files.set(delayFile, value),
    enabled: () => JSON.parse(files.get(packageFile)!).dsh.profile.bundles.includes('demo-plugin')
  }
}

describe('在线插件 fixture 的受控变更屏障', () => {
  it('读到部分文件或坏值时保持中间态，写零后放行真实 RPC', async () => {
    const app = fixture()
    app.setControl(JSON.stringify({ mutation: 60_000 }))
    const mutation = app.request('setBundleEnabled', { name: 'demo-plugin', enabled: false })
    for (const control of ['{', '{"mutation":-1}', '{"mutation":"invalid"}', undefined]) {
      app.setControl(control)
      await vi.advanceTimersByTimeAsync(100)
      expect(app.enabled()).toBe(true)
      expect(mutation.end).not.toHaveBeenCalled()
    }
    app.setControl(JSON.stringify({ mutation: 0 }))
    await vi.advanceTimersByTimeAsync(100)
    expect(app.enabled()).toBe(false)
    expect(mutation.end).toHaveBeenCalledTimes(1)
    expect(JSON.parse(mutation.end.mock.calls[0]![0]).result.ok).toBe(true)
  })

  it('暂停变更时读取操作不被阻塞', async () => {
    const app = fixture()
    app.setControl(JSON.stringify({ mutation: 60_000 }))
    const list = app.request('listBundles', {})
    expect(list.end).toHaveBeenCalledTimes(1)
    expect(JSON.parse(list.end.mock.calls[0]![0]).result.ok).toBe(true)
    expect(app.enabled()).toBe(true)
  })

  it('没有控制键时仍遵循环境延迟', async () => {
    const app = fixture('250')
    app.setControl('{}')
    const mutation = app.request('setBundleEnabled', { name: 'demo-plugin', enabled: false })
    await vi.advanceTimersByTimeAsync(200)
    expect(mutation.end).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(50)
    expect(app.enabled()).toBe(false)
    expect(mutation.end).toHaveBeenCalledTimes(1)
    expect(JSON.parse(mutation.end.mock.calls[0]![0]).result.ok).toBe(true)
  })

  it('控制值为零时不必等环境延迟', async () => {
    const app = fixture('250')
    app.setControl('{"mutation":0}')
    const mutation = app.request('setBundleEnabled', { name: 'demo-plugin', enabled: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(app.enabled()).toBe(false)
    expect(mutation.end).toHaveBeenCalledTimes(1)
    expect(JSON.parse(mutation.end.mock.calls[0]![0]).result.ok).toBe(true)
  })
})
