/** 验证实际打包资源与 Electron 目标一致；afterPack 位于签名和发行资产生成之前。 */
import { createRequire } from 'node:module'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  assertSafePath,
  nativeArtifact,
  PNPM_VERSION,
  validatePnpmDirectory
} from './bundle-pnpm.mjs'

const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder'))
const { Arch } = builderRequire('builder-util')

/** 使用当前 builder-util 的真实 Arch enum；不按构建主机架构回退。 */
export function targetFromContext(context) {
  if (!Number.isInteger(context.arch) || typeof Arch[context.arch] !== 'string') {
    throw new Error('electron-builder 提供了无效的目标架构')
  }
  return nativeArtifact(context.electronPlatformName, Arch[context.arch])
}

export async function afterPack(context) {
  const target = targetFromContext(context)
  if (
    typeof context.appOutDir !== 'string' ||
    typeof context.packager?.getResourcesDir !== 'function'
  ) {
    throw new Error('electron-builder 缺少实际打包资源目录上下文')
  }
  const appOutDir = resolve(context.appOutDir)
  const resources = context.packager.getResourcesDir(context.appOutDir)
  if (typeof resources !== 'string') throw new Error('electron-builder 资源目录无效')
  const directory = join(resolve(resources), 'pnpm-runtime', 'pnpm')
  assertSafePath(appOutDir, directory)
  const pending = [directory]
  let entries = 0
  while (pending.length) {
    const current = pending.pop()
    assertSafePath(appOutDir, current)
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (
        ++entries > 10_000 ||
        entry.isSymbolicLink() ||
        (!entry.isDirectory() && !entry.isFile())
      ) {
        throw new Error('pnpm 打包资源包含链接、特殊文件或超过条目上限')
      }
      if (entry.isDirectory()) pending.push(join(current, entry.name))
    }
  }
  validatePnpmDirectory(directory, target)
  console.log(
    `[verify-pnpm-target] pnpm@${PNPM_VERSION} 与 ${target.platform}-${target.arch} 打包资源一致`
  )
}

export default afterPack
