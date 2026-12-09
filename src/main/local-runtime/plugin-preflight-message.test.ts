import { describe, expect, it } from 'vitest'
import { preflightFailureMessage } from './plugin-preflight-message'
import { PluginPreflightError, type PreflightFailure } from './plugin-preflight'

function failure(partial: Partial<PreflightFailure>): PreflightFailure {
  return { kind: 'unknown', raw: '', spec: 'target@1.0.0', ...partial }
}

function error(partial: Partial<PreflightFailure>, message = 'pnpm tail'): PluginPreflightError {
  return new PluginPreflightError(message, failure(partial))
}

describe('preflightFailureMessage', () => {
  it('blames an existing profile dependency when it is unrelated to the target plugin', () => {
    const text = preflightFailureMessage(
      error({
        kind: 'missing-version',
        packageName: 'dsh-openviking-manager',
        packageVersion: '0.9.0',
        spec: 'dsh-genui@0.18.0'
      }),
      'npmmirror'
    )
    expect(text).toContain('dsh-openviking-manager@0.9.0')
    expect(text).toContain('dsh-genui')
    expect(text).toContain('未改动当前版本')
    expect(text).toContain('解决办法')
    expect(text).toContain('npmmirror')
    expect(text).toContain('plugin-operations.<日期>.log')
  })

  it('suggests switching the source only when the source is the mirror', () => {
    const missing = {
      kind: 'missing-version' as const,
      packageName: 'some-dep',
      packageVersion: '1.0.0'
    }
    const mirror = preflightFailureMessage(error(missing), 'npmmirror')
    expect(mirror).toContain('切换')
    expect(mirror).toContain('npmjs（官方源）')
    const official = preflightFailureMessage(error(missing), 'npmjs')
    expect(official).toContain('npmjs')
    expect(official).not.toContain('切换')
    expect(official).toContain('核对')
  })

  it('states the supply-chain check without asserting why it failed', () => {
    const chain = { kind: 'supply-chain' as const, passed: 108, total: 328 }
    const mirror = preflightFailureMessage(error(chain), 'npmmirror')
    expect(mirror).toContain('108/328')
    expect(mirror).toContain('供应链发布年龄校验')
    expect(mirror).toContain('未改动当前版本')
    expect(mirror).toContain('切换')
    // 原因只陈述「未通过」，滞后只是建议里的可能性；官方源上不预设滞后、也不建议切到自己。
    const official = preflightFailureMessage(error(chain), 'npmjs')
    expect(official).toContain('108/328')
    expect(official).not.toContain('滞后')
    expect(official).not.toContain('切换')
  })

  it('describes a network failure without blaming the install source alone', () => {
    const text = preflightFailureMessage(error({ kind: 'network' }), 'npmmirror')
    expect(text).toContain('网络失败')
    expect(text).toContain('可能涉及')
    expect(text).toContain('检查网络或代理')
    expect(text).not.toContain('无法访问安装源')
  })

  it('falls back to the pnpm output tail when the failure cannot be classified', () => {
    const text = preflightFailureMessage(
      error({}, 'Could not install from "missing.tgz"'),
      'npmmirror'
    )
    expect(text).toContain('升级前依赖预检失败')
    expect(text).toContain('missing.tgz')
    expect(text).toContain('未改动当前版本')
  })
})
