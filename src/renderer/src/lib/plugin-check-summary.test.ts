import { describe, expect, it } from 'vitest'
import { createTranslator } from '@shared/i18n'
import { pluginCheckSummary, type PluginCheckSummaryInput } from './plugin-check-summary'

const zh = createTranslator('zh')
const en = createTranslator('en')

const base: PluginCheckSummaryInput = {
  checked: 3,
  updates: 0,
  incompatible: 0,
  failed: 0,
  skipped: { locked: 0, source: 0, busy: 0 }
}

describe('plugin check summary', () => {
  it('全绿时给「已是最新」并用 ok 语气', () => {
    expect(pluginCheckSummary(zh, base)).toEqual({
      kind: 'ok',
      detail: '当前列表已是最新',
      log: '批量检查完成：已检查 3 项，当前列表已是最新'
    })
  })

  it('只列本次发生的类别，跳过原因按顺序拼在括号里', () => {
    const summary = pluginCheckSummary(zh, {
      checked: 1,
      updates: 2,
      incompatible: 1,
      failed: 0,
      skipped: { locked: 1, source: 2, busy: 1 }
    })
    expect(summary.detail).toBe(
      '2 项有可用更新；1 项版本不兼容；跳过 4 项（锁定 1、来源不支持 2、忙碌 1）'
    )
    expect(summary.kind).toBe('warn')
    expect(summary.log).toBe(`批量检查完成：已检查 1 项，${summary.detail}`)
  })

  it('有失败时语气升级为 err，并保留更新与跳过的结论', () => {
    const summary = pluginCheckSummary(zh, {
      checked: 2,
      updates: 0,
      incompatible: 0,
      failed: 1,
      skipped: { locked: 0, source: 1, busy: 0 }
    })
    expect(summary.kind).toBe('err')
    expect(summary.detail).toBe('1 项检查失败；跳过 1 项（来源不支持 1）')
  })

  it('英文用分号与逗号连接，占位符全部替换', () => {
    const summary = pluginCheckSummary(en, {
      checked: 3,
      updates: 1,
      incompatible: 0,
      failed: 1,
      skipped: { locked: 0, source: 0, busy: 2 }
    })
    expect(summary.detail).toBe('1 with updates available; 1 check(s) failed; Skipped 2 (busy 2)')
    expect(summary.log).toBe(`Batch check complete: checked 3, ${summary.detail}`)
    expect(summary.detail).not.toMatch(/\{\w+\}/)
  })
})
