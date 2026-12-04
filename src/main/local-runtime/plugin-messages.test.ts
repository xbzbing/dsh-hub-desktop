import { afterEach, describe, expect, it } from 'vitest'
import { configurePluginMessages, pluginMessage } from './plugin-messages'
import { resolveLanguage, type Language, type LanguagePreference } from '@shared/settings'
import { MESSAGES, MESSAGE_KEYS } from '@shared/i18n/messages'
import { createPluginVersionCatalogReader } from './plugin-version-catalog'
import { createManagedPluginCommandRunner } from './plugin-managed-command'
import type { LocalInstance } from '@shared/contracts'

afterEach(() => configurePluginMessages(() => 'zh'))

describe('main plugin messages', () => {
  it('defaults to Chinese without a runtime controller', () => {
    expect(pluginMessage('main.plugin.update.exactVersion')).toBe('更新目标必须是精确版本')
  })

  it('reads language for every call and interpolates parameters', () => {
    let language: Language = 'zh'
    configurePluginMessages(() => language)
    expect(pluginMessage('main.plugin.catalog.notInstalled', { name: '@scope/demo' })).toBe(
      '插件未安装：@scope/demo'
    )
    language = 'en'
    expect(pluginMessage('main.plugin.catalog.notInstalled', { name: '@scope/demo' })).toBe(
      'Plugin is not installed: @scope/demo'
    )
    language = 'zh'
    expect(pluginMessage('main.plugin.phase.stopping')).toBe('正在停止 Hub 托管实例')
  })

  it('resolves system preferences with the shared language policy before translating', () => {
    let preference: LanguagePreference = 'system'
    let locale = 'zh-Hans-CN'
    configurePluginMessages(() => resolveLanguage(preference, locale))
    expect(pluginMessage('main.plugin.phase.stopping')).toBe('正在停止 Hub 托管实例')
    locale = 'en-US'
    expect(pluginMessage('main.plugin.phase.stopping')).toBe('Stopping the Hub-managed instance')
    preference = 'zh'
    expect(pluginMessage('main.plugin.phase.stopping')).toBe('正在停止 Hub 托管实例')
  })

  it('renders every new main message in both languages with all placeholders resolved', () => {
    const keys = MESSAGE_KEYS.filter((key) => key.startsWith('main.plugin.'))
    expect(keys.length).toBeGreaterThan(0)
    for (const language of ['zh', 'en'] as const) {
      configurePluginMessages(() => language)
      for (const key of keys) {
        const params = Object.fromEntries(
          [...MESSAGES[key][language].matchAll(/\{(\w+)\}/g)].map((match) => [
            match[1]!,
            `value-${match[1]}`
          ])
        )
        const rendered = pluginMessage(key, params)
        expect(rendered, key).not.toMatch(/\{\w+\}/)
        expect(rendered, key).not.toContain('undefined')
        for (const value of Object.values(params)) expect(rendered, key).toContain(value)
      }
    }
  })

  it('preserves all recovery parameters, including literal substitution metacharacters', () => {
    const params = { version: '1.2.3', reason: '$& <failed>', restoreReason: '$1 unavailable' }
    expect(pluginMessage('main.plugin.update.restoreFailed', params)).toBe(
      '更新失败且恢复失败，插件实际状态需人工确认；安装失败：$& <failed>；恢复失败：$1 unavailable'
    )
    configurePluginMessages(() => 'en')
    expect(pluginMessage('main.plugin.update.restoreFailed', params)).toBe(
      'The update and recovery both failed; verify the actual plugin state manually. Installation failure: $& <failed>; recovery failure: $1 unavailable'
    )
    expect(pluginMessage('main.plugin.update.restored', params)).toBe(
      'The update failed; previous version 1.2.3 and its enabled state were restored: $& <failed>'
    )
  })

  it('uses the current locale for actual version catalog errors', async () => {
    let language: Language = 'zh'
    configurePluginMessages(() => language)
    const reader = createPluginVersionCatalogReader({
      runPlugin: async () => ({ code: 0, stdout: '{}', stderr: '' })
    })
    const read = () =>
      reader.read(
        { id: 'i18n-instance' } as LocalInstance,
        { name: 'bad/name', version: '1.0.0' },
        { entry: '/unread/dsh', version: '0.2.3' },
        'npmjs'
      )
    await expect(read()).rejects.toMatchObject({ message: '插件包名无效，无法读取版本目录' })
    language = 'en'
    await expect(read()).rejects.toMatchObject({
      message: 'The plugin package name is invalid; the version catalog cannot be read'
    })
  })

  it('keeps managed command diagnostic redaction in English errors', async () => {
    configurePluginMessages(() => 'en')
    const runner = createManagedPluginCommandRunner(
      {
        run: async () => {
          throw new Error('unused')
        },
        runManaged: async () => {
          throw new Error('npmToken=private-token https://registry.test/pkg?token=secret-url')
        },
        homeAndProfile: () => ({ home: '/unread/home', profile: 'web' }),
        resolveNode: () => '/unread/node',
        nodeInvocation: { command: '/unread/node', args: [], env: {} },
        inheritShellEnv: () => false,
        shellEnv: async () => null,
        loginPath: async () => null
      },
      async () => ({ home: '/unread/home', profile: 'web', node: '/unread/node', env: {} })
    )
    const error = await runner
      .runManagedPlugin({ id: 'i18n-instance' } as LocalInstance, ['add', 'demo@1.0.0'], {
        entry: '/unread/dsh',
        version: '0.2.3'
      })
      .catch((value: unknown) => value)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('The managed plugin command result cannot be confirmed:')
    expect(message).toContain('npmToken=***')
    expect(message).not.toContain('private-token')
    expect(message).not.toContain('secret-url')
  })
})
