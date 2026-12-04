import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

/** 合法 npm 包体，用于真实完整性与归档结构校验；不运行包管理器或下载包。 */
export function pluginArtifactBytes(name: string, version: string): Buffer {
  const manifest = {
    name,
    version,
    engines: { dsh: '>=0.1.7-rc.2' },
    dsh: { bundle: { patch: './cordis.patch.yml' } }
  }
  const files = [
    { path: 'package/package.json', data: JSON.stringify(manifest) },
    { path: 'package/cordis.patch.yml', data: 'plugins: {}\n' }
  ]
  const parts: Buffer[] = []
  for (const file of files) {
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

export function pluginArtifactIntegrity(name: string, version: string): string {
  return `sha512-${createHash('sha512').update(pluginArtifactBytes(name, version)).digest('base64')}`
}

export async function seedPluginArtifacts(dataDir: string): Promise<void> {
  const json: Record<string, unknown> = {}
  const bytes: Record<string, string> = {}
  for (const base of ['https://registry.npmjs.org', 'https://registry.npmmirror.com']) {
    for (const name of ['demo-plugin', 'other-plugin']) {
      for (const version of ['1.0.0', '1.0.9', '1.0.10', '1.1.0', '1.2.0']) {
        const tarball = `${base}/${name}/-/${name}-${version}.tgz`
        const body = pluginArtifactBytes(name, version)
        json[`${base}/${encodeURIComponent(name)}/${version}`] = {
          name,
          version,
          engines: { dsh: '>=0.1.7-rc.2' },
          dsh: { bundle: { patch: './cordis.patch.yml' } },
          dist: {
            tarball,
            integrity: pluginArtifactIntegrity(name, version),
            shasum: createHash('sha1').update(body).digest('hex')
          }
        }
        bytes[tarball] = body.toString('base64')
      }
    }
  }
  await writeFile(
    join(dataDir, 'plugin-artifact-fixture.json'),
    JSON.stringify({ json, bytes }),
    'utf8'
  )
}
