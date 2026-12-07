/**
 * 批量检查的结论句：只在右下角 toast 与底部信息栏出现，插件卡内不再渲染检查日志行。
 * 纯函数，UI 只消费结果，不内联计数分支。
 */
import type { Translator } from '@shared/i18n'

/** 一次批量检查的计数：实际检查数、各类结果与三类跳过原因。 */
export interface PluginCheckSummaryInput {
  checked: number
  updates: number
  incompatible: number
  failed: number
  skipped: { locked: number; source: number; busy: number }
}

export interface PluginCheckSummary {
  /** toast 语气：有失败用 err，有不兼容用 warn，其余 ok。 */
  kind: 'ok' | 'warn' | 'err'
  /** toast 明细：只列本次真的发生的类别，全绿时给一句已是最新。 */
  detail: string
  /** 信息栏一行：已检查数量 + 同一句结论，便于事后回看。 */
  log: string
}

/**
 * 把本次批量检查的计数拼成一句结论。列表类明细（哪些插件有更新）另由调用方写信息栏，
 * 这里只保留数量与跳过原因，避免 toast 被长清单撑开。
 */
export function pluginCheckSummary(
  t: Translator,
  input: PluginCheckSummaryInput
): PluginCheckSummary {
  const { checked, updates, incompatible, failed, skipped } = input
  const skippedCount = skipped.locked + skipped.source + skipped.busy
  const parts: string[] = []
  if (updates > 0) parts.push(t('detail.plugin.checkResult.updates', { count: updates }))
  if (incompatible > 0) {
    parts.push(t('detail.plugin.checkResult.incompatible', { count: incompatible }))
  }
  if (failed > 0) parts.push(t('detail.plugin.checkResult.failed', { count: failed }))
  if (skippedCount > 0) {
    const reasons: string[] = []
    if (skipped.locked > 0) {
      reasons.push(t('detail.plugin.checkResult.skippedLocked', { count: skipped.locked }))
    }
    if (skipped.source > 0) {
      reasons.push(t('detail.plugin.checkResult.skippedSource', { count: skipped.source }))
    }
    if (skipped.busy > 0) {
      reasons.push(t('detail.plugin.checkResult.skippedBusy', { count: skipped.busy }))
    }
    parts.push(
      t('detail.plugin.checkResult.skipped', {
        count: skippedCount,
        reasons: reasons.join(t('common.listSeparator'))
      })
    )
  }
  const detail =
    parts.length > 0
      ? parts.join(t('common.clauseSeparator'))
      : t('detail.plugin.checkResult.upToDate')
  return {
    kind: failed > 0 ? 'err' : incompatible > 0 ? 'warn' : 'ok',
    detail,
    log: t('detail.plugin.log.checkAllDone', { count: checked, detail })
  }
}
