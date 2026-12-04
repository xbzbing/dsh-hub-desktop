import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { VERSION } from './plugins-fixture'

/** 支持 wrapper 的入口、环境与参数透传契约；不调用用户安装的启动器。 */
export async function seedPluginWrappers(dataDir: string): Promise<NodeJS.ProcessEnv> {
  const bin = join(dataDir, 'wrapper-bin')
  await mkdir(bin, { recursive: true })
  const source = [
    '#!/usr/bin/env node',
    "const { spawn } = require('node:child_process')",
    "const fs = require('node:fs')",
    `if (process.argv.includes('--version')) { process.stdout.write(${JSON.stringify(VERSION)}); process.exit(0) }`,
    `fs.writeFileSync(${JSON.stringify(join(dataDir, 'wrapper-spawn.json'))}, JSON.stringify({ entry: process.env.DSH_BIN, home: process.env.DSH_HOME, args: process.argv.slice(2) }))`,
    "if (!process.env.DSH_BIN) throw new Error('Missing fixture dsh entry')",
    "const child = spawn(process.execPath, ['--expose-internals', process.env.DSH_BIN, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env })",
    "for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))",
    "child.on('error', () => { process.exitCode = 1 })",
    "child.on('close', (code) => process.exit(code ?? 1))"
  ].join('\n')
  for (const launcher of ['dush', 'duush']) {
    const script = join(bin, `${launcher}.cjs`)
    await writeFile(script, source)
    await writeFile(join(bin, `${launcher}.cmd`), `@node "%~dp0\\${launcher}.cjs" %*\r\n`)
    if (process.platform !== 'win32') {
      const executable = join(bin, launcher)
      await writeFile(executable, source)
      await chmod(executable, 0o755)
    }
  }
  return { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` }
}
