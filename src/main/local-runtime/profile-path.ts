import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

/** 尚未创建的 profile 也按已存在的祖先解析，避免符号链接路径绕过写入互斥。 */
export function canonicalProfilePath(path: string): string {
  let ancestor = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      return join(realpathSync(ancestor), ...missing.reverse())
    } catch {
      const parent = dirname(ancestor)
      if (parent === ancestor) return resolve(path)
      missing.push(basename(ancestor))
      ancestor = parent
    }
  }
}
