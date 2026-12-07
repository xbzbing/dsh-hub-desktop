import {
  Children,
  isValidElement,
  type CSSProperties,
  type ReactElement,
  type ReactNode
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeConfirmPromptPayload } from '@shared/contracts'
import { createTranslator, type Translator } from '@shared/i18n'

const harness = vi.hoisted(() => ({
  hooks: null as {
    values: unknown[]
    cursor: number
    mounted: boolean
    effect?: () => void | (() => void)
    cleanup?: () => void
  } | null,
  store: null as { t: Translator; workspaceOpen: boolean; workspaceOpening: boolean } | null,
  subscribe: vi.fn(),
  list: vi.fn(),
  reply: vi.fn(),
  unsubscribe: vi.fn()
}))

// The node runner has no DOM; retain hook state while exercising the real bridge callbacks.
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState: (initial: unknown) => {
      const hooks = harness.hooks
      if (!hooks) return react.useState(initial)
      const index = hooks.cursor++
      if (!(index in hooks.values)) hooks.values[index] = initial
      return [
        hooks.values[index],
        (next: unknown) => {
          hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next
        }
      ]
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const hooks = harness.hooks
      if (!hooks) return react.useEffect(effect, deps)
      if (!hooks.mounted) {
        hooks.mounted = true
        hooks.effect = effect
      }
    }
  }
})
vi.mock('../store', () => ({
  useAppStore: (selector: (state: NonNullable<typeof harness.store>) => unknown) => {
    if (!harness.store) throw new Error('Missing test store')
    return selector(harness.store)
  }
}))

let RuntimeConfirmDialogs: (typeof import('./RuntimeConfirmDialogs'))['default']
beforeAll(async () => {
  vi.stubGlobal('window', {
    dshHub: {
      runtime: {
        onRuntimeConfirm: harness.subscribe,
        listRuntimeConfirms: harness.list,
        replyRuntimeConfirm: harness.reply
      }
    }
  })
  RuntimeConfirmDialogs = (await import('./RuntimeConfirmDialogs')).default
})
beforeEach(() => {
  vi.clearAllMocks()
  harness.hooks = { values: [], cursor: 0, mounted: false }
  harness.store = { t: createTranslator('zh'), workspaceOpen: false, workspaceOpening: false }
  harness.subscribe.mockReturnValue(harness.unsubscribe)
  harness.list.mockResolvedValue({ ok: true, value: [] })
  harness.reply.mockResolvedValue({ ok: true, value: null })
})
afterEach(() => {
  harness.hooks?.cleanup?.()
  harness.hooks = null
})

const builds: RuntimeConfirmPromptPayload = {
  requestId: 'opaque-build-request',
  kind: 'dsh-dependency-builds',
  version: '0.2.2-rc.2',
  packages: ['@parcel/watcher@2.5.1', 'esbuild@0.25.0']
}

function render(): ReactNode {
  const hooks = harness.hooks
  if (!hooks) throw new Error('Missing test hooks')
  hooks.cursor = 0
  const tree = RuntimeConfirmDialogs()
  if (hooks.effect) {
    const effect = hooks.effect
    hooks.effect = undefined
    const cleanup = effect()
    if (cleanup) hooks.cleanup = cleanup
  }
  return tree
}

function html(tree: ReactNode): string {
  const hooks = harness.hooks
  harness.hooks = null
  try {
    return renderToStaticMarkup(tree)
  } finally {
    harness.hooks = hooks
  }
}

function emit(prompt: RuntimeConfirmPromptPayload): void {
  const listener = harness.subscribe.mock.calls[0]?.[0]
  if (!listener) throw new Error('Missing prompt listener')
  listener(prompt)
}

function show(prompt: RuntimeConfirmPromptPayload = builds): ReactNode {
  expect(render()).toBeNull()
  emit(prompt)
  return render()
}

type ElementProps = {
  children?: ReactNode
  footer?: ReactNode
  'data-testid'?: string
  style?: CSSProperties
  tabIndex?: number
  onClick: () => void
  onClose: () => void
}
function elements(tree: ReactNode): ReactElement<ElementProps>[] {
  return Children.toArray(tree).flatMap((node) =>
    isValidElement<ElementProps>(node)
      ? [node, ...elements(node.props.children), ...elements(node.props.footer)]
      : []
  )
}
function element(tree: ReactNode, testId: string): ReactElement<ElementProps> {
  const found = elements(tree).find((node) => node.props['data-testid'] === testId)
  if (!found) throw new Error(`Missing element: ${testId}`)
  return found
}

describe('RuntimeConfirmDialogs dependency builds', () => {
  it.each(['zh', 'en'] as const)(
    'shows the exact version, packages and execution risk in %s',
    (lang) => {
      if (!harness.store) throw new Error('Missing test store')
      harness.store.t = createTranslator(lang)
      const tree = show()
      const markup = html(tree)
      expect(markup).toContain('data-testid="runtime-confirm-builds"')
      expect(markup).toContain('@deepseek-ai/dsh@0.2.2-rc.2')
      expect(markup).toContain('<li>@parcel/watcher@2.5.1</li><li>esbuild@0.25.0</li>')
      expect(markup).toContain(lang === 'zh' ? '当前用户权限' : 'current user permissions')
      expect(markup).toContain(lang === 'zh' ? '文件和网络' : 'files and the network')
      expect(markup).toContain(
        lang === 'zh' ? '精确版本保存在' : 'saved for each exact dependency version'
      )
      expect(markup).toContain(lang === 'zh' ? '私有 workspace' : 'private workspace')
      expect(markup).toContain(
        lang === 'zh'
          ? '不适用于其他 dsh 版本或全局安装'
          : 'not for other dsh versions or global installations'
      )
      expect(markup).toContain(lang === 'zh' ? '重试或修复' : 'retries or repairs')
      expect(markup).toContain(lang === 'zh' ? '无需重新询问' : 'without asking')
      expect(markup).toContain(lang === 'zh' ? '来源未变时' : 'if the source is unchanged')
      expect(markup).toContain(
        lang === 'zh'
          ? '切换下载来源需重新批准'
          : 'Changing registry sources requires approval again'
      )
      expect(markup).not.toContain(
        lang === 'zh' ? '仅授权本次请求' : 'only to these packages in this request'
      )
      expect(markup).toContain(
        lang === 'zh' ? '允许这些脚本并继续' : 'Allow these scripts &amp; continue'
      )
      expect(markup).not.toContain('runtime-confirm-registry')
      expect(markup).not.toContain('<input')
      expect(markup).not.toContain('<textarea')
      expect(harness.reply).not.toHaveBeenCalled()
    }
  )

  it('keeps long lists complete, keyboard-scrollable, wrapped and escaped', () => {
    const packages = Array.from({ length: 100 }, (_, index) => `@scope/native-${index}@1.0.0`)
    packages.push(`<script>${'long-name-'.repeat(100)}</script>`)
    const tree = show({ ...builds, packages })
    const list = element(tree, 'runtime-confirm-builds-list')
    expect(list.type).toBe('ul')
    expect(list.props.tabIndex).toBe(0)
    expect(list.props.style).toMatchObject({
      maxHeight: 'min(16rem, 35vh)',
      overflowY: 'auto',
      overflowWrap: 'anywhere'
    })
    const markup = html(tree)
    expect(markup.match(/<li>/g)).toHaveLength(packages.length)
    expect(markup).toContain('@scope/native-99@1.0.0')
    expect(markup).toContain('&lt;script&gt;')
    expect(markup).not.toContain('<script>')
  })

  it.each(['workspaceOpen', 'workspaceOpening'] as const)('preserves %s modal scoping', (field) => {
    if (!harness.store) throw new Error('Missing test store')
    harness.store[field] = true
    expect(html(show())).toContain('overlay-workspace')
  })

  it.each(['accept', 'cancel', 'close'] as const)(
    'replies only with requestId and bool on %s',
    (action) => {
      const tree = show()
      if (action === 'close') {
        if (!isValidElement<ElementProps>(tree)) throw new Error('Missing modal')
        tree.props.onClose()
      } else {
        element(tree, `runtime-confirm-${action}`).props.onClick()
      }
      expect(harness.reply).toHaveBeenCalledExactlyOnceWith(builds.requestId, action === 'accept')
      expect(render()).toBeNull()
    }
  )

  it('deduplicates event/snapshot prompts and advances without waiting for a reply', async () => {
    harness.list.mockResolvedValue({ ok: true, value: [builds] })
    harness.reply.mockReturnValue(new Promise(() => {}))
    render()
    emit(builds)
    await Promise.resolve()
    emit({ ...builds, requestId: 'next-request', version: '0.3.0' })
    element(render(), 'runtime-confirm-accept').props.onClick()
    expect(html(render())).toContain('@deepseek-ai/dsh@0.3.0')
    element(render(), 'runtime-confirm-cancel').props.onClick()
    expect(render()).toBeNull()
    expect(harness.reply.mock.calls).toEqual([
      [builds.requestId, true],
      ['next-request', false]
    ])
  })

  it('restores an early prompt from the snapshot and unsubscribes on unmount', async () => {
    harness.list.mockResolvedValue({ ok: true, value: [builds] })
    expect(render()).toBeNull()
    await Promise.resolve()
    expect(html(render())).toContain('runtime-confirm-builds')
    harness.hooks?.cleanup?.()
    if (harness.hooks) harness.hooks.cleanup = undefined
    expect(harness.unsubscribe).toHaveBeenCalledOnce()
  })

  it('preserves download provenance and shows the npm global upgrade target', () => {
    const download: RuntimeConfirmPromptPayload = {
      requestId: 'download-request',
      kind: 'dsh-download',
      version: '0.3.0',
      registry: 'https://registry.example'
    }
    const tree = show(download)
    expect(html(tree)).toContain('下载来源：https://registry.example')
    expect(html(tree)).not.toContain('runtime-confirm-builds-list')
    emit({
      requestId: 'legacy-request',
      kind: 'system-dsh-upgrade',
      current: '0.2.0',
      latest: '0.3.0',
      prefix: '/usr/local'
    })
    element(tree, 'runtime-confirm-cancel').props.onClick()
    expect(html(render())).toContain('runtime-confirm-upgrade')
    expect(html(render())).toContain('当前 0.2.0，最新 0.3.0')
    expect(html(render())).toContain('/usr/local')
  })

  it.each(['zh', 'en'] as const)(
    'describes the default download source as installer configuration in %s',
    (language) => {
      if (!harness.store) throw new Error('Missing test store')
      harness.store.t = createTranslator(language)
      const markup = html(
        show({ requestId: 'default-source', kind: 'dsh-download', version: '0.3.0', registry: '' })
      )
      expect(markup).toContain(
        language === 'zh'
          ? '下载来源：安装器默认配置'
          : 'Download from: default installer configuration'
      )
      expect(markup).not.toContain(language === 'zh' ? '系统 npm' : 'npm configuration')
    }
  )
})
