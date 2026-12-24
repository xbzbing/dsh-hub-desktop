import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createTranslator, type Translator } from '@shared/i18n'
import { DshVersionPanel } from './DshVersionControl'
import type { DshVersionControl } from './useDshVersionControl'

vi.mock('../store', () => ({
  useAppStore: (selector: (state: { t: Translator }) => unknown) =>
    selector({ t: createTranslator('zh') })
}))

const update = { current: '0.2.0', latest: '0.3.0', hasUpdate: true, canUpgrade: true }

function control(overrides: Partial<DshVersionControl> = {}): DshVersionControl {
  return {
    runCheck: vi.fn(async () => {}),
    runUpgrade: vi.fn(async () => {}),
    checking: false,
    active: false,
    versionCheck: null,
    checkError: null,
    upgradeFail: null,
    progress: null,
    ...overrides
  }
}

function panel(value: DshVersionControl | null): { tree: ReactNode; html: string } {
  const tree = DshVersionPanel({ control: value })
  return { tree, html: renderToStaticMarkup(tree) }
}

type ButtonProps = {
  children?: ReactNode
  'data-testid'?: string
  className?: string
  hidden?: boolean
  onClick: () => void
}

function elements(tree: ReactNode): ReactElement<ButtonProps>[] {
  return Children.toArray(tree).flatMap((node) =>
    isValidElement<ButtonProps>(node) ? [node, ...elements(node.props.children)] : []
  )
}

function button(tree: ReactNode, testId: string): ReactElement<ButtonProps> {
  const found = elements(tree).find(
    (node) => node.type === 'button' && node.props['data-testid'] === testId
  )
  if (!found) throw new Error(`Missing button: ${testId}`)
  return found
}

describe('DshVersionPanel', () => {
  it('does not expose local version controls for a null control', () => {
    expect(panel(null).html).toBe('')
  })

  it('always renders the idle status and primary check action for a local control', () => {
    const { html } = panel(control())
    expect(html).toContain('data-testid="version-manage"')
    expect(html).toContain('dsh-version-control__status')
    expect(html).toContain('dsh-version-control__icon')
    expect(html).toContain('dsh-version-control__copy')
    expect(html).toContain('dsh-version-control__actions')
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('data-testid="check-version-btn"')
    expect(html).toContain('检查更新')
    expect(html).toContain('版本更新')
    expect(html).toContain('检查可用的新版本')
  })

  it('keeps upgrading and rechecking in the same action slot when an update is available', () => {
    const value = control({ versionCheck: update })
    const { tree, html } = panel(value)
    expect(html).toContain('dsh-version-control--update')
    expect(html).toContain('data-testid="version-check-result"')
    expect(html).toContain('新版本 0.3.0 可用')
    expect(html).not.toContain('当前 0.2.0')
    expect(html).toContain('aria-label="检查更新"')
    button(tree, 'upgrade-btn').props.onClick()
    button(tree, 'check-version-btn').props.onClick()
    expect(value.runUpgrade).toHaveBeenCalledOnce()
    expect(value.runCheck).toHaveBeenCalledOnce()
  })

  it('uses the same primary action slot for checking and disables every button', () => {
    const value = control({ checking: true, versionCheck: update, checkError: 'old error' })
    const { tree, html } = panel(value)
    expect(html).toContain('检查中…')
    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('dsh-version-control--active')
    expect(html).toContain('dsh-version-control__icon--spin')
    expect(html).not.toContain('version-check-result')
    expect(html).not.toContain('old error')
    expect(html.match(/<button\b/g)).toHaveLength(html.match(/disabled=""/g)?.length ?? 0)
    button(tree, 'check-version-btn').props.onClick()
    expect(value.runCheck).not.toHaveBeenCalled()
    expect(value.runUpgrade).not.toHaveBeenCalled()
  })

  it.each([
    { phase: 'checking', label: '检查中' },
    { phase: 'downloading', label: '下载中' },
    { phase: 'installing', label: '安装中' }
  ] as const)(
    'announces the real $phase stage without logs or invented percentages',
    ({ phase, label }) => {
      const value = control({
        active: true,
        versionCheck: update,
        checkError: 'old check failure',
        upgradeFail: 'old upgrade failure',
        progress: {
          instanceId: 'isolated',
          phase,
          at: '2026-01-01T00:00:00Z',
          version: '0.3.0',
          detail: 'npm verbose downloaded 42 packages'
        }
      })
      const { tree, html } = panel(value)
      expect(html).toContain('data-testid="upgrade-progress"')
      expect(html).toContain(label)
      expect(html).toContain('v0.3.0')
      expect(html).toContain('dsh-version-control__icon--spin')
      expect(html).toContain('aria-busy="true"')
      expect(html).not.toContain('old check failure')
      expect(html).not.toContain('old upgrade failure')
      expect(html).not.toContain('npm verbose')
      expect(html).not.toContain('%')
      expect(html).not.toContain('progressbar')
      expect(html.match(/<button\b/g)).toHaveLength(html.match(/disabled=""/g)?.length ?? 0)
      button(tree, 'upgrade-btn').props.onClick()
      button(tree, 'check-version-btn').props.onClick()
      expect(value.runUpgrade).not.toHaveBeenCalled()
      expect(value.runCheck).not.toHaveBeenCalled()
    }
  )

  it('spins the status icon only while an update operation is in progress', () => {
    const inactive: Partial<DshVersionControl>[] = [
      {},
      { versionCheck: update },
      { versionCheck: { ...update, hasUpdate: false } },
      { checkError: 'failed check' },
      { upgradeFail: 'failed upgrade' },
      { progress: { instanceId: 'isolated', phase: 'done', at: '2026-01-01T00:00:00Z' } }
    ]
    for (const state of inactive) {
      expect(panel(control(state)).html).not.toContain('dsh-version-control__icon--spin')
    }
    expect(panel(control({ checking: true })).html).toContain('dsh-version-control__icon--spin')
    for (const phase of ['done', 'error'] as const) {
      const { html } = panel(
        control({
          active: true,
          upgradeFail: phase === 'error' ? 'terminal error' : null,
          progress: { instanceId: 'isolated', phase, version: '0.3.0', at: '2026-01-01T00:00:00Z' }
        })
      )
      expect(html).not.toContain('dsh-version-control__icon--spin')
    }
  })

  it.each(['checking', 'active'] as const)(
    'guards a previously rendered upgrade against a new %s state',
    (busy) => {
      const value = control({ versionCheck: update })
      const { tree } = panel(value)
      value[busy] = true
      button(tree, 'upgrade-btn').props.onClick()
      button(tree, 'check-version-btn').props.onClick()
      expect(value.runUpgrade).not.toHaveBeenCalled()
      expect(value.runCheck).not.toHaveBeenCalled()
    }
  )

  it('shows the latest-version state and lets the user check again', () => {
    const value = control({ versionCheck: { ...update, hasUpdate: false } })
    const { tree, html } = panel(value)
    expect(html).toContain('已是最新版本')
    expect(html).toContain('dsh-version-control--success')
    expect(html).toContain('data-testid="version-check-result"')
    expect(html).not.toContain('data-testid="upgrade-btn"')
    button(tree, 'check-version-btn').props.onClick()
    expect(value.runCheck).toHaveBeenCalledOnce()
  })

  it('shows the npm global target for a managed system dsh', () => {
    const { html } = panel(
      control({
        versionCheck: {
          ...update,
          systemInstall: 'npm-global',
          systemPrefix: '/Users/x/.local'
        }
      })
    )
    expect(html).toContain('新版本 0.3.0 可用')
    expect(html).toContain('系统 dsh（npm 全局：/Users/x/.local）')
    expect(html).toContain('data-testid="upgrade-btn"')
  })

  it.each([
    { reason: 'not-local', text: '仅本地实例支持版本管理' },
    { reason: 'runtime-external', text: '外部接管的 dsh 由你自行管理' },
    { reason: 'global-unmanaged', text: '请使用原安装器手动升级' },
    { reason: 'global-npm-missing', text: '找不到可用的系统 npm' }
  ] as const)('explains $reason without allowing an upgrade', ({ reason, text }) => {
    for (const hasUpdate of [false, true]) {
      const { html } = panel(
        control({ versionCheck: { ...update, canUpgrade: false, hasUpdate, reason } })
      )
      expect(html).toContain(text)
      expect(html).toContain('data-testid="version-check-result"')
      expect(html).toContain('data-testid="check-version-btn"')
      expect(html.includes('新版本 0.3.0 可用')).toBe(hasUpdate)
      expect(html).not.toContain('data-testid="upgrade-btn"')
    }
  })

  it.each([
    {
      field: 'checkError',
      summary: '检查更新失败',
      status: 'version-check-error',
      retry: 'check-retry-btn'
    },
    {
      field: 'upgradeFail',
      summary: '升级失败',
      status: 'upgrade-error',
      retry: 'upgrade-retry-btn'
    }
  ] as const)(
    'keeps a stable $field summary and complete, escaped native details',
    ({ field, summary, status, retry }) => {
      const error = `network error <script>alert('unsafe')</script>\n${'long/path/'.repeat(100)}END`
      const value = control({ versionCheck: update, [field]: error })
      const { tree, html } = panel(value)
      expect(html).toContain('dsh-version-control--error')
      expect(html).toContain('role="alert"')
      expect(html).toContain(`data-testid="${status}">${summary}</p>`)
      expect(html).toContain('<details class="dsh-version-control__details">')
      expect(html).toContain('<summary>查看详情</summary>')
      expect(html).toContain('class="dsh-version-control__details-body"')
      expect(html).toContain('long/path/'.repeat(100))
      expect(html).toContain('END</pre>')
      expect(html).toContain('&lt;script&gt;')
      expect(html).not.toContain('<script>')
      expect(html).not.toContain('<details open')
      button(tree, retry).props.onClick()
      expect(field === 'checkError' ? value.runCheck : value.runUpgrade).toHaveBeenCalledOnce()
    }
  )

  it('keeps the upgrade retry and a separate recheck action in the fixed action slot', () => {
    const value = control({ upgradeFail: 'upgrade rejected' })
    const { tree, html } = panel(value)
    expect(html).toContain('data-testid="upgrade-retry-btn"')
    expect(html).toContain('data-testid="check-version-btn"')
    button(tree, 'check-version-btn').props.onClick()
    expect(value.runCheck).toHaveBeenCalledOnce()
    expect(value.runUpgrade).not.toHaveBeenCalled()
  })

  it('shows completed upgrades and their version without retaining the upgrade action', () => {
    const { html } = panel(
      control({
        progress: {
          instanceId: 'isolated',
          phase: 'done',
          version: '0.3.0',
          at: '2026-01-01T00:00:00Z'
        }
      })
    )
    expect(html).toContain('data-testid="upgrade-done"')
    expect(html).toContain('已完成')
    expect(html).toContain('v0.3.0')
    expect(html).toContain('data-testid="check-version-btn"')
    expect(html).not.toContain('data-testid="upgrade-btn"')
  })

  it.each(['done', 'error'] as const)(
    'shows a terminal %s event while the upgrade request is still pending',
    (phase) => {
      const { html } = panel(
        control({
          active: true,
          upgradeFail: phase === 'error' ? 'terminal error' : null,
          progress: { instanceId: 'isolated', phase, version: '0.3.0', at: '2026-01-01T00:00:00Z' }
        })
      )
      expect(html).toContain(
        phase === 'done' ? 'data-testid="upgrade-done"' : 'data-testid="upgrade-error"'
      )
      expect(html).not.toContain('data-testid="upgrade-progress"')
      expect(html.match(/<button\b/g)).toHaveLength(html.match(/disabled=""/g)?.length ?? 0)
    }
  )

  it('prefers a fresh check result over a retained completion event', () => {
    const { html } = panel(
      control({
        versionCheck: { ...update, hasUpdate: false },
        progress: { instanceId: 'isolated', phase: 'done', at: '2026-01-01T00:00:00Z' }
      })
    )
    expect(html).toContain('已是最新版本')
    expect(html).not.toContain('data-testid="upgrade-done"')
  })

  it('handles an unknown current version and preserves a long latest version in its text and title', () => {
    const latest = `0.3.0-rc.${'very-long-version.'.repeat(30)}`
    const { html } = panel(control({ versionCheck: { ...update, current: null, latest } }))
    expect(html).toContain(`新版本 ${latest} 可用`)
    expect(html).toContain(`title="新版本 ${latest} 可用"`)
    expect(html).toContain('data-testid="upgrade-btn"')
  })

  it('preserves exactly two slots and nests keyed native details inside the status copy across states', () => {
    const states: Partial<DshVersionControl>[] = [
      {},
      { checking: true },
      { versionCheck: update },
      { versionCheck: { ...update, hasUpdate: false } },
      { versionCheck: { ...update, canUpgrade: false, reason: 'runtime-external' } },
      { checkError: 'failed check' },
      { upgradeFail: 'failed upgrade' },
      { active: true },
      { progress: { instanceId: 'isolated', phase: 'done', at: '2026-01-01T00:00:00Z' } }
    ]
    for (const state of states) {
      const { tree, html } = panel(control(state))
      expect(isValidElement<{ children: ReactNode }>(tree)).toBe(true)
      if (!isValidElement<{ children: ReactNode }>(tree)) throw new Error('Missing version panel')
      const slots = Children.toArray(tree.props.children).filter(isValidElement)
      expect(slots.map((slot) => slot.type)).toEqual(['div', 'div'])
      expect(slots.map((slot) => (slot.props as ButtonProps).className)).toEqual([
        'dsh-version-control__status',
        'dsh-version-control__actions'
      ])
      expect(html).not.toContain('dsh-version-control__details-slot')
      const copy = elements(tree).find(
        (node) => node.props.className === 'dsh-version-control__copy'
      )
      if (!copy) throw new Error('Missing status copy')
      const children = Array.isArray(copy.props.children)
        ? copy.props.children
        : [copy.props.children]
      const details = children.find(
        (node): node is ReactElement<ButtonProps> =>
          isValidElement<ButtonProps>(node) && node.type === 'details'
      )
      if (!details) throw new Error('Native details must belong to status copy')
      const error = state.checkError ?? state.upgradeFail ?? null
      expect(details.key).toBe(error === null ? 'no-error' : `error:${error}`)
      expect(details.props.hidden).toBe(error === null)
      expect(elements(copy).filter((node) => node.type === 'details')).toHaveLength(1)
      expect(html.match(/class="dsh-version-control__details-body"/g)).toHaveLength(1)
      expect(html.match(/class="dsh-version-control__actions"/g)).toHaveLength(1)
      expect(html.match(/<button\b/g)).toHaveLength(2)
      expect(html.match(/class="meta dsh-version-control__title"/g)).toHaveLength(1)
      expect(html.match(/class="meta dsh-version-control__description"/g)).toHaveLength(1)
    }
  })

  it('uses distinct details keys for absent errors and error text that matches the empty-state marker', () => {
    const key = (value: DshVersionControl): string | null => {
      const { tree } = panel(value)
      const copy = elements(tree).find(
        (node) => node.props.className === 'dsh-version-control__copy'
      )
      if (!copy) throw new Error('Missing status copy')
      const children = Array.isArray(copy.props.children)
        ? copy.props.children
        : [copy.props.children]
      const details = children.find(
        (node): node is ReactElement<ButtonProps> =>
          isValidElement<ButtonProps>(node) && node.type === 'details'
      )
      if (!details) throw new Error('Missing keyed details')
      return details.key
    }
    expect(key(control())).toBe('no-error')
    expect(key(control({ checkError: 'no-error' }))).toBe('error:no-error')
  })
})
