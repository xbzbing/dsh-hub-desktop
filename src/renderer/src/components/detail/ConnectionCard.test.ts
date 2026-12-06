import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { LocalInstance } from '@shared/contracts'
import { createTranslator } from '@shared/i18n'
import ConnectionCard, { type ConnectionCardProps } from './ConnectionCard'

const record: LocalInstance = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Local instance',
  transport: 'local',
  authMode: 'auto',
  dshVersion: null,
  port: null,
  profile: null,
  launcher: null,
  useDefaultSpace: false,
  runCommand: null,
  autoStart: false,
  autoRestart: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z'
}

function props(language: 'zh' | 'en' = 'zh', saving = false): ConnectionCardProps {
  return {
    t: createTranslator(language),
    record,
    address: '127.0.0.1:—',
    authPhase: undefined,
    canOpenInBrowser: false,
    onLogin: vi.fn(),
    onCopyAddress: vi.fn(),
    onOpenInBrowser: vi.fn(),
    onLogout: vi.fn(),
    localSettings: {
      autoStart: false,
      autoRestart: true,
      saving,
      onToggleAutoStart: vi.fn(),
      onToggleAutoRestart: vi.fn()
    }
  }
}

function switchTags(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*role="switch"[^>]*>/g)].map(([tag]) => tag)
}

describe('ConnectionCard local settings', () => {
  it.each(['zh', 'en'] as const)(
    'associates each %s label with its switch and keeps its help outside the label',
    (language) => {
      const value = props(language)
      const html = renderToStaticMarkup(createElement(ConnectionCard, value))
      const labels = [...html.matchAll(/<label\b[^>]*for="([^"]+)"[^>]*>([^<]*)<\/label>/g)]
      const switches = switchTags(html)
      const helps = [...html.matchAll(/<span\b[^>]*class="info-tip-btn"[^>]*>/g)].map(
        ([tag]) => tag
      )
      expect(labels).toHaveLength(2)
      expect(switches).toHaveLength(2)
      expect(helps).toHaveLength(2)
      for (const [index, labelKey, hintKey] of [
        [0, 'detail.autoStartLabel', 'detail.autoStartHint'],
        [1, 'detail.autoRestartLabel', 'detail.autoRestartHint']
      ] as const) {
        const label = labels[index]!
        expect(label[2]).toBe(value.t(labelKey))
        expect(switches[index]).toContain(`id="${label[1]}"`)
        expect(switches[index]).toContain(`aria-label="${value.t(labelKey)}"`)
        expect(html).toContain(`${label[0]}<span class="info-tip`)
        const help = helps[index]!
        expect(help).toContain(`aria-label="${value.t(labelKey)}"`)
        const bubbleId = help.match(/aria-describedby="([^"]+)"/)?.[1]
        expect(bubbleId).toBeTruthy()
        expect(html).toContain(`id="${bubbleId}" role="tooltip">${value.t(hintKey)}</span>`)
      }
      expect(labels[0]![1]).not.toBe(labels[1]![1])
    }
  )

  it('uses distinct switch ids when multiple connection cards share a render tree', () => {
    const html = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        createElement(ConnectionCard, props()),
        createElement(ConnectionCard, props())
      )
    )
    const ids = switchTags(html).map((tag) => tag.match(/\bid="([^"]+)"/)?.[1])
    expect(ids).toHaveLength(4)
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(4)
  })

  it.each([false, true])(
    'disables both switches together while saving=%s without changing values',
    (saving) => {
      const html = renderToStaticMarkup(createElement(ConnectionCard, props('zh', saving)))
      const switches = switchTags(html)
      expect(html).toContain(`aria-busy="${saving}"`)
      expect(switches).toHaveLength(2)
      expect(switches.map((tag) => tag.includes('disabled=""'))).toEqual([saving, saving])
      expect(switches[0]).toContain('aria-checked="false"')
      expect(switches[1]).toContain('aria-checked="true"')
      expect(html.match(/class="info-tip-btn" tabindex="0"/g)).toHaveLength(2)
    }
  )

  it('omits instance settings when none are provided', () => {
    const html = renderToStaticMarkup(
      createElement(ConnectionCard, { ...props(), localSettings: undefined })
    )
    expect(html).not.toContain('detail-instance-management')
    expect(switchTags(html)).toEqual([])
  })
})
