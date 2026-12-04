import { describe, expect, it } from 'vitest'
import { pluginRegistryArguments, pluginRegistryEnvironment } from './plugin-registry-arguments'

describe('plugin registry selection', () => {
  it('scoped view/add share the same explicit registry override', () => {
    for (const command of ['view', 'add']) {
      expect(pluginRegistryArguments([command, '@scope/plugin@1.2.0'], 'npmjs', true)).toEqual([
        '--registry=https://registry.npmjs.org',
        '--config.@scope:registry=https://registry.npmjs.org'
      ])
    }
  })
  it('remove uses the universal configuration option on pnpm 10 and 12', () => {
    expect(pluginRegistryArguments(['remove', '@scope/plugin'], 'npmmirror', true)).toEqual([
      '--config.registry=https://registry.npmmirror.com',
      '--config.@scope:registry=https://registry.npmmirror.com'
    ])
  })
  it('pnpm 10 internal view receives both environment spellings', () => {
    expect(pluginRegistryEnvironment(['store', 'add', '@scope/plugin@1.2.0'], 'npmjs')).toEqual({
      'npm_config_@scope:registry': 'https://registry.npmjs.org',
      'NPM_CONFIG_@scope:registry': 'https://registry.npmjs.org'
    })
  })
  it('does not infer scopes from file paths, Git URLs or manifest fields', () => {
    expect(pluginRegistryEnvironment(['add', 'file:/repo/@scope/plugin'], 'npmjs')).toEqual({})
    expect(pluginRegistryArguments(['add', 'github:scope/plugin'], 'npmjs', true)).toEqual([
      '--registry=https://registry.npmjs.org'
    ])
    expect(
      pluginRegistryArguments(['view', 'plugin', 'peerDependencies.@scope/foo'], 'npmjs', true)
    ).toEqual(['--registry=https://registry.npmjs.org'])
  })
  it('preserves unspecified registries and the CLI argument dialect', () => {
    expect(pluginRegistryArguments(['add', 'plugin'], undefined)).toEqual([])
    expect(pluginRegistryArguments(['view', 'plugin'], 'npmmirror')).toEqual([
      '--registry',
      'https://registry.npmmirror.com'
    ])
  })
})
