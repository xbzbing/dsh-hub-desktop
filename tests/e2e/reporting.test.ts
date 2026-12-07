import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import config from '../../playwright.config'

describe('E2E 报告与质量门禁', () => {
  it('立即展示失败，并保存成功用例的结果和步骤耗时', () => {
    expect(config.reporter).toEqual([
      ['list', { printFailuresInline: true }],
      ['json', { outputFile: 'test-results/e2e-results.json' }],
      ['perfetto', { outputFile: 'test-results/e2e-timeline.json.gz' }]
    ])
    expect(config.retries).toBe(0)
    expect(config.use?.trace).toBe('retain-on-failure')
  })

  it('Linux 与 Windows 都按分片上传耗时报告，分片合起来覆盖完整 E2E 并保留失败证据', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8').replace(/\r\n/g, '\n')
    for (const platform of ['linux', 'windows']) {
      expect(workflow).toContain('name: e2e-timing-reports-' + platform + '-${{ matrix.shard }}')
    }
    expect(workflow.match(/- name: Upload E2E timing reports\n {8}if: always\(\)/g)).toHaveLength(2)
    // 并行靠 runner 隔离而不是同进程多 worker（ADR-0029）：每片固定 1 个 worker。
    expect(workflow.match(/shard: \[1, 2\]/g)).toHaveLength(2)
    expect(workflow.match(/DSH_HUB_E2E_WORKERS: '1'/g)).toHaveLength(2)
    expect(workflow.match(/pnpm test:e2e --shard=\$\{\{ matrix\.shard \}\}\/2/g)).toHaveLength(2)
    expect(workflow.match(/pnpm test:e2e/g)).toHaveLength(2)
    expect(workflow).toContain('name: e2e-failure-artifacts-linux-${{ matrix.shard }}')
    expect(workflow).toContain('name: e2e-failure-artifacts-windows-${{ matrix.shard }}')
    expect(workflow.match(/test-results\/e2e-results\.json/g)).toHaveLength(2)
    expect(workflow.match(/test-results\/e2e-timeline\.json\.gz/g)).toHaveLength(2)
  })
})
