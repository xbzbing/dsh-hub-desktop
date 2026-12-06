import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Page } from '@playwright/test'

const assertions = vi.hoisted(() => ({ visible: vi.fn() }))
vi.mock('@playwright/test', () => ({
  _electron: { launch: vi.fn() },
  expect: (locator: unknown) => ({ toBeVisible: () => assertions.visible(locator) })
}))

import { openDetail } from './plugins-fixture'

type View = 'loading' | 'home' | 'detail'
type Target = 'home' | 'detail' | 'card' | 'ready' | 'global-button' | 'home-button'

interface VirtualView {
  view: View
  clicks: string[]
  foreignButton: boolean
}

/** 等待或点击会推进恢复；即时 isVisible 不等待加载完成。 */
class VirtualLocator {
  constructor(
    readonly state: VirtualView,
    readonly target: Target
  ) {}

  or(other: VirtualLocator): VirtualLocator {
    expect([this.target, other.target].sort()).toEqual(['detail', 'home'])
    return new VirtualLocator(this.state, 'ready')
  }

  first(): VirtualLocator {
    return this
  }

  locator(selector: string): VirtualLocator {
    expect(this.target).toBe('home')
    expect(selector).toBe('button[data-testid^="detail-"]')
    return new VirtualLocator(this.state, 'home-button')
  }

  async isVisible(): Promise<boolean> {
    return this.target === 'detail' && this.state.view === 'detail'
  }

  async click(): Promise<void> {
    if (this.state.view === 'loading') this.state.view = 'detail'
    if (this.target === 'global-button' && this.state.view === 'detail') {
      this.state.clicks.push('detail-overview-btn')
      this.state.view = 'home'
    } else if (this.target === 'global-button' && this.state.foreignButton) {
      this.state.clicks.push('detail-foreign')
    } else {
      expect(this.state.view).toBe('home')
      this.state.clicks.push('detail-instance')
      this.state.view = 'detail'
    }
  }
}

function virtualPage(view: View, foreignButton = false) {
  const state: VirtualView = { view, clicks: [], foreignButton }
  assertions.visible.mockImplementation(async (locator: VirtualLocator) => {
    if (state.view === 'loading') state.view = 'detail'
    const visible =
      locator.target === 'ready'
        ? state.view === 'home' || state.view === 'detail'
        : locator.target === 'home'
          ? state.view === 'home'
          : state.view === 'detail'
    expect(visible, `Expected ${locator.target} while view is ${state.view}`).toBe(true)
  })
  const page = {
    getByTestId: (id: string) => {
      const targets: Record<string, Target> = {
        'view-home': 'home',
        'view-detail': 'detail',
        'plugins-card': 'card'
      }
      const target = targets[id]
      if (target === undefined) throw new Error(`Unexpected test id: ${id}`)
      return new VirtualLocator(state, target)
    },
    locator: () => new VirtualLocator(state, 'global-button')
  } as unknown as Page
  return { page, state }
}

beforeEach(() => vi.clearAllMocks())

describe('openDetail 的恢复与导航契约', () => {
  it('恢复尚未完成时等待详情，不误点返回总览', async () => {
    const { page, state } = virtualPage('loading')
    await openDetail(page)
    expect(state.view).toBe('detail')
    expect(state.clicks).toEqual([])
    expect(assertions.visible).toHaveBeenCalledWith(expect.objectContaining({ target: 'card' }))
  })

  it('已经恢复到详情时不发起导航', async () => {
    const { page, state } = virtualPage('detail')
    await openDetail(page)
    expect(state.view).toBe('detail')
    expect(state.clicks).toEqual([])
    expect(assertions.visible).toHaveBeenCalledWith(expect.objectContaining({ target: 'card' }))
  })

  it('从总览打开该实例详情', async () => {
    const { page, state } = virtualPage('home')
    await openDetail(page)
    expect(state.view).toBe('detail')
    expect(state.clicks).toEqual(['detail-instance'])
    expect(assertions.visible).toHaveBeenCalledWith(expect.objectContaining({ target: 'card' }))
  })

  it('只点击总览范围内的入口，忽略其他 detail- 元素', async () => {
    const { page, state } = virtualPage('home', true)
    await openDetail(page)
    expect(state.view).toBe('detail')
    expect(state.clicks).toEqual(['detail-instance'])
    expect(assertions.visible).toHaveBeenCalledWith(expect.objectContaining({ target: 'card' }))
  })
})
