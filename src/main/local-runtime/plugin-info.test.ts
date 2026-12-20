import { resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  MAX_ICON_BYTES,
  authorName,
  defaultReadIcon,
  defaultReadLocale,
  defaultReadManifest,
  iconDataUri,
  iconMediaType,
  infoFromPath,
  installDirOf,
  installSourceOf,
  type PluginInfoReaders,
  type PluginManifest
} from './plugin-info'

/**
 * 插件 manifest / list 输出的读取与字段装配。
 *
 * 重点守卫三条线：
 * - **locale 覆盖**：locale/<lang>.json 的 meta 覆盖 package.json 的英文原值；缺失回落原值。
 * - **安装来源判定**：from / version / resolved 三个字段的组合决定 npm / github / file / unknown。
 * - **enabled 的语义**：只有含 host 半（dsh.bundle.patch）的插件才由 bundles 决定加载与否；
 *   纯 client 插件无法单独禁用 → null（不是 false）。
 */

/** 内存版读取器：按目录给出 manifest / icon / locale。 */
function readersOf(options: {
  manifest?: PluginManifest | null
  icon?: string | null
  locale?: { meta?: { title?: string; description?: string } } | null
  gitConfig?: string | null
}): PluginInfoReaders {
  return {
    readManifest: () => options.manifest ?? null,
    readIcon: () => options.icon ?? null,
    readLocale: () => options.locale ?? null,
    readGitConfig: () => options.gitConfig ?? null
  }
}

describe('authorName', () => {
  it('字符串形式', () => {
    expect(authorName('demo-author')).toBe('demo-author')
    expect(authorName('  demo-author  ')).toBe('demo-author')
  })

  it('对象形式的 name 字段', () => {
    expect(authorName({ name: 'demo-author', email: 'a@b.c' })).toBe('demo-author')
  })

  it('空串 / 无 name / 非对象 → null', () => {
    expect(authorName('')).toBeNull()
    expect(authorName('   ')).toBeNull()
    expect(authorName({})).toBeNull()
    expect(authorName({ name: '' })).toBeNull()
    expect(authorName(null)).toBeNull()
    expect(authorName(42)).toBeNull()
  })
})

describe('installSourceOf', () => {
  it('resolved 指向 registry → npm', () => {
    expect(
      installSourceOf({
        from: 'demo-plugin',
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/x'
      })
    ).toBe('npm')
  })

  it('from 以 github: / git+ / git@ 开头 → github', () => {
    expect(installSourceOf({ from: 'github:owner/repo' })).toBe('github')
    expect(installSourceOf({ from: 'git+https://github.com/owner/repo.git' })).toBe('github')
    expect(installSourceOf({ from: 'git@github.com:owner/repo.git' })).toBe('github')
  })

  it('from 含 github.com → github', () => {
    expect(installSourceOf({ from: 'https://github.com/owner/repo' })).toBe('github')
  })

  it('version 里的 github: / codeload 地址 → github（pnpm 的列表形态）', () => {
    expect(installSourceOf({ from: 'demo-plugin', version: 'github:owner/repo#abc123' })).toBe(
      'github'
    )
    expect(
      installSourceOf({
        from: 'demo-plugin',
        resolved: 'https://codeload.github.com/owner/repo/tar.gz/abc123'
      })
    ).toBe('github')
  })

  it('file: / link: → file', () => {
    expect(installSourceOf({ from: 'file:../local' })).toBe('file')
    expect(installSourceOf({ from: 'link:../local' })).toBe('file')
  })

  it('resolved 为 file: / link: 的 tarball 列表形态 → file', () => {
    expect(
      installSourceOf({
        from: 'demo-plugin',
        version: '0.9.1',
        resolved: 'file:../../plugin-data/demo-plugin/demo-plugin-0.9.1.tgz'
      })
    ).toBe('file')
    expect(
      installSourceOf({
        from: 'demo-plugin',
        version: '1.0.0',
        resolved: 'link:../demo-plugin'
      })
    ).toBe('file')
  })

  it('无 resolved 但有普通语义化 version → npm', () => {
    expect(installSourceOf({ from: 'demo-plugin', version: '1.0.0' })).toBe('npm')
  })

  it('信息不足 → unknown', () => {
    expect(installSourceOf({})).toBe('unknown')
    expect(installSourceOf({ version: 'owner/repo' })).toBe('unknown')
  })
})

describe('iconMediaType', () => {
  it('按扩展名给出支持的 MIME', () => {
    expect(iconMediaType('/p/icon.svg')).toBe('image/svg+xml')
    expect(iconMediaType('/p/icon.png')).toBe('image/png')
    expect(iconMediaType('/p/icon.jpg')).toBe('image/jpeg')
    expect(iconMediaType('/p/icon.jpeg')).toBe('image/jpeg')
    expect(iconMediaType('/p/icon.webp')).toBe('image/webp')
  })

  it('扩展名大小写不敏感', () => {
    expect(iconMediaType('/p/ICON.WEBP')).toBe('image/webp')
    expect(iconMediaType('/p/Icon.SvG')).toBe('image/svg+xml')
  })

  it('不支持的扩展名 / 无扩展名 → null（列表按无图标降级）', () => {
    expect(iconMediaType('/p/icon.gif')).toBeNull()
    expect(iconMediaType('/p/icon')).toBeNull()
  })
})

describe('iconDataUri', () => {
  it('按 MIME 生成 data-uri（WebP 不再被标成 SVG）', () => {
    expect(iconDataUri('UklGRg==', 'image/webp')).toBe('data:image/webp;base64,UklGRg==')
  })

  it('没读到图标或类型不支持 → null', () => {
    expect(iconDataUri(null, 'image/webp')).toBeNull()
    expect(iconDataUri('UklGRg==', null)).toBeNull()
  })

  it('超过 256 KiB → null；恰好在上限时保留', () => {
    const atLimit = Buffer.alloc(MAX_ICON_BYTES).toString('base64')
    expect(iconDataUri(atLimit, 'image/png')).not.toBeNull()
    const overLimit = Buffer.alloc(MAX_ICON_BYTES + 1).toString('base64')
    expect(iconDataUri(overLimit, 'image/png')).toBeNull()
  })
})

describe('默认读取器', () => {
  it('读不到 / 不可解析时按 null（列表降级，不报错）', () => {
    expect(defaultReadManifest('/不存在的路径/xyz')).toBeNull()
    expect(defaultReadIcon('/不存在的路径/icon.svg')).toBeNull()
    expect(defaultReadLocale('/不存在的路径/locale.json')).toBeNull()
  })
})

describe('installDirOf', () => {
  it('file: 相对路径按 profile 目录解析', () => {
    expect(installDirOf({ version: 'file:../demo-plugin' }, '/tmp/profile/node_modules')).toBe(
      resolvePath('/tmp/profile', '../demo-plugin')
    )
  })

  it('version 不是本地说明时回落 from', () => {
    expect(
      installDirOf(
        { from: 'link:../demo-plugin', version: 'github:owner/repo' },
        '/tmp/profile/node_modules'
      )
    ).toBe(resolvePath('/tmp/profile', '../demo-plugin'))
  })

  it('resolved 的本地目录说明 → 解析目录', () => {
    expect(
      installDirOf(
        { from: 'demo-plugin', version: '0.9.1', resolved: 'link:../resolved-plugin' },
        '/tmp/profile/node_modules'
      )
    ).toBe(resolvePath('/tmp/profile', '../resolved-plugin'))
    expect(
      installDirOf(
        { from: 'demo-plugin', version: '0.9.1', resolved: 'file:../resolved-plugin' },
        '/tmp/profile/node_modules'
      )
    ).toBe(resolvePath('/tmp/profile', '../resolved-plugin'))
  })

  it('resolved 的本地归档不是安装目录 → null', () => {
    expect(
      installDirOf(
        {
          from: 'demo-plugin',
          version: '0.9.1',
          resolved: 'file:../../plugin-data/demo-plugin/demo-plugin-0.9.1.tgz'
        },
        '/tmp/profile/node_modules'
      )
    ).toBeNull()
    expect(
      installDirOf(
        { from: 'demo-plugin', version: '0.9.1', resolved: 'link:../demo-plugin.tar.gz' },
        '/tmp/profile/node_modules'
      )
    ).toBeNull()
  })

  it('file: URL 与绝对路径原样解析', () => {
    // 用平台自己的 file URL（Windows 带盘符），避免把 POSIX 路径的 URL 当成跨平台夹具。
    const target = resolvePath('/tmp/demo-plugin')
    expect(installDirOf({ version: pathToFileURL(target).href }, '/tmp/profile/node_modules')).toBe(
      target
    )
    expect(installDirOf({ version: 'file:/tmp/demo-plugin' }, '/tmp/profile/node_modules')).toBe(
      target
    )
  })

  it('非本地安装 / 空说明 → null', () => {
    expect(installDirOf({ version: '1.0.0' }, '/tmp/profile/node_modules')).toBeNull()
    expect(installDirOf({ version: 'file:' }, '/tmp/profile/node_modules')).toBeNull()
    expect(installDirOf({}, '/tmp/profile/node_modules')).toBeNull()
  })
})

describe('infoFromPath', () => {
  const manifest: PluginManifest = {
    name: 'demo-plugin',
    version: '1.0.0',
    description: '英文简介',
    author: 'demo-author',
    license: 'MIT',
    homepage: 'https://github.com/demo/demo-plugin',
    dependencies: { 'left-pad': '^1.0.0' },
    peerDependencies: { '@deepseek-ai/dsh': '>=0.1.7-rc.2' },
    engines: { node: '>=20' },
    icon: 'icon.svg',
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } }
  }

  it('装配基础字段', () => {
    const info = infoFromPath(
      readersOf({ manifest }),
      'demo-plugin',
      { from: 'demo-plugin', version: '1.0.0', resolved: 'https://registry.npmjs.org/x' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.name).toBe('demo-plugin')
    expect(info.version).toBe('1.0.0')
    expect(info.author).toBe('demo-author')
    expect(info.license).toBe('MIT')
    expect(info.description).toBe('英文简介')
    expect(info.dependencies).toEqual(['left-pad'])
    expect(info.dshPeer).toBe('>=0.1.7-rc.2')
    expect(info.nodeEngine).toBe('>=20')
    expect(info.npmUrl).toBe('https://www.npmjs.com/package/demo-plugin')
    expect(info.githubUrl).toBe('https://github.com/demo/demo-plugin')
    expect(info.installDir).toBeNull()
    expect(info.installSource).toBe('npm')
    expect(info.updateCheckable).toBe(true)
    expect(info.hasHostSide).toBe(true)
    expect(info.hasClientSide).toBe(true)
  })

  it('locale 的 title / description 覆盖 package.json 原值', () => {
    const info = infoFromPath(
      readersOf({
        manifest,
        locale: { meta: { title: '示例插件', description: '中文简介' } }
      }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.title).toBe('示例插件')
    expect(info.description).toBe('中文简介')
  })

  it('locale 缺失时回落 package.json 原值', () => {
    const info = infoFromPath(
      readersOf({ manifest, locale: null }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.title).toBeNull()
    expect(info.description).toBe('英文简介')
  })

  it('locale 的 title 为空白串时按缺失处理', () => {
    const info = infoFromPath(
      readersOf({ manifest, locale: { meta: { title: '   ' } } }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.title).toBeNull()
  })

  it('含 host 半时 enabled 由 bundles 决定', () => {
    const withBundles = (bundles: readonly string[] | null): boolean | null =>
      infoFromPath(
        readersOf({ manifest }),
        'demo-plugin',
        { version: '1.0.0' },
        '/tmp/profile/node_modules',
        'zh',
        bundles
      ).enabled
    expect(withBundles(['demo-plugin'])).toBe(true)
    expect(withBundles(['other'])).toBe(false)
    // bundles 未知（null）时按已启用处理。
    expect(withBundles(null)).toBe(true)
  })

  it('纯 client 插件的 enabled 为 null（无法单独禁用，不是 false）', () => {
    const clientOnly: PluginManifest = { name: 'client-only', dsh: { client: { platform: 'web' } } }
    const info = infoFromPath(
      readersOf({ manifest: clientOnly }),
      'client-only',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      ['client-only']
    )
    expect(info.hasHostSide).toBe(false)
    expect(info.hasClientSide).toBe(true)
    expect(info.enabled).toBeNull()
  })

  it('版本优先取列表给出的值，其次 manifest，都没有时用占位符', () => {
    const withEntry = infoFromPath(
      readersOf({ manifest }),
      'demo-plugin',
      { version: '2.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(withEntry.version).toBe('2.0.0')

    const withoutEntry = infoFromPath(
      readersOf({ manifest }),
      'demo-plugin',
      {},
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(withoutEntry.version).toBe('1.0.0')

    const noManifest = infoFromPath(
      readersOf({ manifest: null }),
      'demo-plugin',
      {},
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(noManifest.version).toBe('—')
  })

  it('本地 file: 安装：版本取本地 manifest，且不参与 npm 检查', () => {
    const info = infoFromPath(
      readersOf({ manifest }),
      'demo-plugin',
      { from: 'demo-plugin', version: 'file:../demo-plugin' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.installSource).toBe('file')
    expect(info.version).toBe('1.0.0')
    expect(info.updateCheckable).toBe(false)
    expect(info.installDir).toBe(resolvePath('/tmp/profile', '../demo-plugin'))
    // 本地安装无法确认是否发布到 npm：不给出 npm 地址。
    expect(info.npmUrl).toBeNull()
  })

  it('本地 tarball 安装：resolved 的 file: 来源按 file 识别，不参与 npm 检查', () => {
    const info = infoFromPath(
      readersOf({ manifest }),
      'demo-plugin',
      {
        from: 'demo-plugin',
        version: '0.9.1',
        resolved: 'file:../../plugin-data/demo-plugin/demo-plugin-0.9.1.tgz'
      },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.installSource).toBe('file')
    expect(info.updateCheckable).toBe(false)
    expect(info.npmUrl).toBeNull()
    expect(info.installDir).toBeNull()
  })

  it('resolved 的本地 link: 安装：安装目录与工作树 GitHub 地址按 resolved 解析', () => {
    const info = infoFromPath(
      readersOf({
        manifest,
        gitConfig: '[remote "origin"]\n\turl = git@github.com:resolved/demo-plugin.git\n'
      }),
      'demo-plugin',
      { from: 'demo-plugin', version: '0.9.1', resolved: 'link:../demo-plugin' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.installSource).toBe('file')
    expect(info.updateCheckable).toBe(false)
    expect(info.installDir).toBe(resolvePath('/tmp/profile', '../demo-plugin'))
    expect(info.githubUrl).toBe('https://github.com/resolved/demo-plugin')
  })

  it('本地安装且工作树是 GitHub 仓库：GitHub 地址取 git remote', () => {
    const info = infoFromPath(
      readersOf({
        manifest,
        gitConfig:
          '[remote "origin"]\n\turl = git@github.com:local/demo-plugin.git\n' +
          '[remote "upstream"]\n\turl = https://github.com/upstream/demo-plugin.git\n'
      }),
      'demo-plugin',
      { from: 'demo-plugin', version: 'file:../demo-plugin' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.githubUrl).toBe('https://github.com/local/demo-plugin')
  })

  it('GitHub 安装：GitHub 地址取安装来源，优先于包清单声明的仓库', () => {
    const info = infoFromPath(
      readersOf({ manifest }),
      'demo-plugin',
      { from: 'demo-plugin', version: 'github:installed/demo-plugin#abc123' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.installSource).toBe('github')
    expect(info.installDir).toBeNull()
    expect(info.npmUrl).toBeNull()
    expect(info.githubUrl).toBe('https://github.com/installed/demo-plugin')
  })

  it('manifest 缺失时字段按缺省处理，不抛错', () => {
    const info = infoFromPath(
      readersOf({ manifest: null }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.author).toBeNull()
    expect(info.license).toBeNull()
    expect(info.dependencies).toEqual([])
    expect(info.dshPeer).toBeNull()
    expect(info.iconDataUri).toBeNull()
    expect(info.publishedAt).toBeNull()
  })

  it('icon 读不到时 iconDataUri 为 null', () => {
    const info = infoFromPath(
      readersOf({ manifest, icon: null }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.iconDataUri).toBeNull()
  })

  it('icon 读到时给出 data-uri', () => {
    const info = infoFromPath(
      readersOf({ manifest, icon: 'PHN2Zz48L3N2Zz4=' }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.iconDataUri).toBe('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')
  })

  it('WebP 图标按 image/webp 内联（MIME 不再写死 svg）', () => {
    const info = infoFromPath(
      readersOf({ manifest: { ...manifest, icon: 'assets/logo.webp' }, icon: 'UklGRg==' }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.iconDataUri).toBe('data:image/webp;base64,UklGRg==')
  })

  it('不支持的图标扩展名按无图标处理', () => {
    const info = infoFromPath(
      readersOf({ manifest: { ...manifest, icon: 'icon.gif' }, icon: 'R0lGODlh' }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.iconDataUri).toBeNull()
  })

  it('图标超过 256 KiB 按无图标处理', () => {
    const info = infoFromPath(
      readersOf({
        manifest,
        icon: Buffer.alloc(MAX_ICON_BYTES + 1).toString('base64')
      }),
      'demo-plugin',
      { version: '1.0.0' },
      '/tmp/profile/node_modules',
      'zh',
      null
    )
    expect(info.iconDataUri).toBeNull()
  })
})
