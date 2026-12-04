import { describe, expect, it } from 'vitest'
import {
  comparePluginVersions,
  pluginRangeCompatible,
  pluginSemver,
  evaluatePluginVersionCompatibility
} from './plugin-version-compatibility'

describe('strict plugin semantic versions', () => {
  it.each([
    '1.0',
    'v1.0.0',
    '01.0.0',
    '1.0.0-01',
    '1.0.0-',
    '1.0.0+',
    '1.0.0\n',
    '9007199254740992.0.0'
  ])('rejects %j', (version) => {
    expect(pluginSemver(version)).toBeNull()
  })

  it('orders prerelease identifiers and ignores build metadata', () => {
    const versions = [
      '1.0.0-alpha',
      '1.0.0-alpha.0',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0'
    ]
    expect([...versions].reverse().sort(comparePluginVersions)).toEqual(versions)
    expect(comparePluginVersions('1.0.0+new', '1.0.0+old')).toBe(0)
    expect(comparePluginVersions('1.0.0-rc9', '1.0.0-rc10')).toBeGreaterThan(0)
    expect(pluginSemver('1.0.0+01')).not.toBeNull()
  })
})

describe('bounded compatibility range grammar', () => {
  it.each([
    ['>=0.2.0 <0.3.0', '0.2.3', true],
    ['>= 0.2.0', '0.2.3', true],
    ['^0.2.0', '0.2.3-rc.1', true],
    ['^0.2.0', '0.3.0-rc.1', false],
    ['~1.2.3', '1.3.0-alpha', false],
    ['^0.0.3', '0.0.4-alpha', false],
    ['<0.2.0 || >=0.3.0', '0.2.3', false],
    ['1.0.0+build', '1.0.0+other', true],
    ['*', '0.2.3-rc.1', true],
    ['', '0.2.3', false],
    ['1.2.x', '1.2.3', null],
    ['>=0.2', '0.2.3', null],
    ['1.0.0 - 2.0.0', '1.2.3', null],
    ['workspace:^', '0.2.3', null],
    ['>=0.2.0 ||', '0.2.3', null],
    ['>=1.0.0-rc10', '1.0.0-rc9', null],
    ['>=1.0.0-alpha.0', '1.0.0-alpha', null]
  ])('%s with %s is %s', (range, runtime, expected) => {
    expect(pluginRangeCompatible(range, runtime)).toBe(expected)
  })

  it('honors engine priority, checks every DSH peer, and refuses malformed declarations', () => {
    expect(
      evaluatePluginVersionCompatibility(
        { engines: { dsh: '^0.2.0' }, peerDependencies: { '@deepseek-ai/dsh': '^0.3.0' } },
        '0.2.3'
      )
    ).toEqual({ compatible: true, dshPeer: '^0.2.0' })
    expect(
      evaluatePluginVersionCompatibility(
        {
          peerDependencies: { '@deepseek-ai/dsh': '^0.2.0', '@deepseek-ai/dsh-client': '>=0.3.0' }
        },
        '0.2.3'
      ).compatible
    ).toBe(false)
    expect(
      evaluatePluginVersionCompatibility(
        { peerDependencies: { '@deepseek-ai/dsh': '^0.2.0', '@deepseek-ai/dsh-client': '0.2.x' } },
        '0.2.3'
      ).compatible
    ).toBeNull()
    expect(
      evaluatePluginVersionCompatibility(
        { engines: { dsh: 3 }, peerDependencies: { '@deepseek-ai/dsh': '*' } },
        '0.2.3'
      ).compatible
    ).toBeNull()
    expect(
      evaluatePluginVersionCompatibility({ engines: [], peerDependencies: {} }, '0.2.3').compatible
    ).toBeNull()
    expect(
      evaluatePluginVersionCompatibility({ peerDependencies: { other: 3 } }, '0.2.3').compatible
    ).toBeNull()
    expect(
      evaluatePluginVersionCompatibility(
        { peerDependencies: { '@deepseek-ai/dsh': 'workspace:^' } },
        '0.2.3'
      ).compatible
    ).toBe(true)
    expect(evaluatePluginVersionCompatibility({}, 'unknown').compatible).toBeNull()
    expect(evaluatePluginVersionCompatibility({}, '0.2.3')).toEqual({
      compatible: true,
      dshPeer: null
    })
  })
})
