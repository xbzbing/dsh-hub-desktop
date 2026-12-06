import { isValidElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import Switch from './Switch'

describe('Switch', () => {
  it('exposes an optional native id for an external label', () => {
    const html = renderToStaticMarkup(
      Switch({ checked: false, onChange: vi.fn(), id: 'auto-start', ariaLabel: 'Auto start' })
    )
    expect(html).toContain('id="auto-start"')
    expect(html).toContain('role="switch"')
    expect(html).toContain('aria-label="Auto start"')
    expect(html).toContain('aria-checked="false"')
  })

  it.each([false, true])('requests the inverse of controlled checked=%s', (checked) => {
    const onChange = vi.fn()
    const tree = Switch({ checked, onChange })
    if (!isValidElement<{ onClick: () => void; 'aria-checked': boolean }>(tree)) {
      throw new Error('Missing native switch button')
    }
    expect(tree.type).toBe('button')
    tree.props.onClick()
    expect(onChange).toHaveBeenCalledExactlyOnceWith(!checked)
    expect(tree.props['aria-checked']).toBe(checked)
  })

  it('keeps a native disabled button and does not invent an id when none is supplied', () => {
    const html = renderToStaticMarkup(Switch({ checked: true, disabled: true, onChange: vi.fn() }))
    expect(html).toContain('disabled=""')
    expect(html).toContain('type="button"')
    expect(html).not.toContain('id=')
  })
})
