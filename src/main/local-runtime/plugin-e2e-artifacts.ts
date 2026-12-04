import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { FetchOptions, SecurityFetcher } from './plugin-security/net'

/** 仅隔离开发 E2E 使用本地响应；真实运行不会启用，不改变包体校验。 */
export function createE2EPluginArtifactFetcher(options: {
  dataRoot: string
  enabled: boolean
  packaged: boolean
  dataDir?: string
}): SecurityFetcher | undefined {
  if (!options.enabled) return undefined
  const root = realpathSync(options.dataRoot)
  if (
    options.packaged ||
    !options.dataDir ||
    resolve(options.dataDir) !== resolve(options.dataRoot) ||
    basename(dirname(root)) !== 'hub-data' ||
    !/^e2e-[a-z0-9-]+$/i.test(basename(root))
  )
    throw new Error(
      'Local plugin artifact fixtures require an isolated development E2E data directory'
    )
  const target = join(root, 'plugin-artifact-fixture.json')
  if (
    realpathSync(target) !== target ||
    !statSync(target).isFile() ||
    statSync(target).size > 50 * 1024 * 1024
  )
    throw new Error('Invalid isolated plugin artifact fixture')
  const raw: unknown = JSON.parse(readFileSync(target, 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid plugin artifact fixture response map')
  const fixture = raw as { json?: Record<string, unknown>; bytes?: Record<string, unknown> }
  const checkSize = (bytes: Buffer, limits?: FetchOptions): Buffer => {
    if (bytes.byteLength > (limits?.maxBytes ?? 30 * 1024 * 1024))
      throw new Error('Isolated artifact response exceeds the configured limit')
    return bytes
  }
  return {
    async fetchJson(url, limits) {
      if (!fixture.json || !Object.hasOwn(fixture.json, url))
        throw new Error('Missing isolated registry response')
      const answer = structuredClone(fixture.json[url])
      checkSize(Buffer.from(JSON.stringify(answer)), limits)
      return answer
    },
    async fetchBytes(url, limits) {
      const value =
        fixture.bytes && Object.hasOwn(fixture.bytes, url) ? fixture.bytes[url] : undefined
      if (typeof value !== 'string') throw new Error('Missing isolated tarball response')
      return checkSize(Buffer.from(value, 'base64'), limits)
    },
    async postJson() {
      throw new Error('Isolated plugin artifact preparation never posts network data')
    }
  }
}
