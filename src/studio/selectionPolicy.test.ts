import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOGIN_CARD_CSS } from '../../electron/loginCardDocument'

function rulesIn(relativePath: string): Array<{ selector: string; body: string }> {
  const css = readFileSync(join(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '')
  return parseRules(css)
}

function parseRules(css: string): Array<{ selector: string; body: string }> {
  return [...css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(match => ({
    selector: match[1]!.trim(),
    body: match[2]!.trim(),
  }))
}

function hasRule(rules: Array<{ selector: string; body: string }>, selectorPart: string, declaration: string): boolean {
  return rules.some(rule => rule.selector.includes(selectorPart) && rule.body.includes(declaration))
}

describe('UI text selection baseline and copyable whitelist', () => {
  it('disables text selection globally while allowing editable controls and keeping buttons non-selectable', () => {
    const studio = rulesIn('src/studio/studio.css')
    const renderers = rulesIn('src/studio/renderers.css')
    const secondaryPopout = rulesIn('src/studio/SecondaryPopout.tsx')
    expect(hasRule(studio, 'html,\nbody,\ndialog,\n[popover],\n:fullscreen', 'user-select: none')).toBe(true)
    expect(hasRule(studio, 'textarea', 'user-select: text')).toBe(true)
    expect(hasRule(studio, "[contenteditable]:not([contenteditable='false'])", 'user-select: text')).toBe(true)
    expect(hasRule(studio, 'button', 'user-select: none')).toBe(true)
    expect(hasRule(renderers, '.danmaku-layer', 'user-select: none')).toBe(true)
    expect(hasRule(renderers, '.danmaku-item', 'user-select: none')).toBe(true)
    expect(hasRule(renderers, '.danmaku-item .bili-emote', '-webkit-user-drag: none')).toBe(true)
    expect(hasRule(secondaryPopout, ':fullscreen', 'user-select: none')).toBe(true)
    expect(studio.some(rule => /(^|,\s*)select(\s*,|$)/.test(rule.selector) && rule.body.includes('user-select: text'))).toBe(false)
  })

  it('whitelists every confirmed copyable region without exposing stage overlays or preview badges', () => {
    const studio = rulesIn('src/studio/studio.css')
    const errorDetails = rulesIn('src/ui/errorDetails.css')
    const bilibiliLottery = rulesIn('src/studio/bilibiliLottery.css')
    const douyuLottery = rulesIn('src/studio/douyu/douyuLottery.css')
    const bilibili = rulesIn('src/studio/bilibili.css')
    const records = rulesIn('src/studio/records/records.css')
    const about = rulesIn('src/studio/about/about.css')
    const streams = rulesIn('src/studio/streams/streams.css')
    const pip = rulesIn('src/studio/pip/pip.css')

    expect(hasRule(errorDetails, '.error-details-code', 'user-select: text')).toBe(true)
    expect(hasRule(errorDetails, '.error-details-toolbar', 'user-select: none')).toBe(true)
    expect(hasRule(bilibiliLottery, '.bilibili-lottery-command', 'user-select: text')).toBe(true)
    expect(hasRule(douyuLottery, '.douyu-lottery-command', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .peer-sync-code', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .form-error', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .cli-hint', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .toast.is-warn', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .toast.is-error', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.crash-message', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .msg-user', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .msg-text', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .drawer .bili-sc-card', 'user-select: text')).toBe(true)
    expect(hasRule(studio, '.studio .facts dd', 'user-select: text')).toBe(true)
    expect(hasRule(records, '.studio .records-meta', 'user-select: text')).toBe(true)
    expect(hasRule(records, '.studio .records-text', 'user-select: text')).toBe(true)
    expect(hasRule(about, '.studio .about-notes pre', 'user-select: text')).toBe(true)
    expect(hasRule(streams, '.studio .xs-state-error', 'user-select: text')).toBe(true)
    expect(hasRule(streams, ".studio .xs-notice[role='alert']", 'user-select: text')).toBe(true)
    expect(hasRule(streams, ".studio .xs-notice[role='alert']", 'pointer-events: auto')).toBe(true)
    expect(hasRule(pip, '.pip-page .pip-status-error', 'user-select: text')).toBe(true)
    expect(hasRule(pip, '.studio .pip-settings .pip-error', 'user-select: text')).toBe(true)
    expect(hasRule(pip, '.pip-page button', 'user-select: none')).toBe(true)
    expect(hasRule(pip, ".pip-page .pip-scroll-region:is([data-scrollable='true']", 'pointer-events: auto')).toBe(true)
    expect(hasRule(pip, '.pip-page .pip-scroll-region .error-details-code', 'max-height: none')).toBe(true)
    expect(hasRule(pip, '.pip-page .pip-scroll-region .error-details-code', 'overflow: visible')).toBe(true)

    // Stage superchat overlay and preview PiP status badge must stay non-selectable.
    expect(hasRule(bilibili, '.bili-sc-card', 'user-select: text')).toBe(false)
    expect(hasRule(studio, '.pip-status-badge', 'user-select: text')).toBe(false)
  })

  it('applies selection baseline and input/error whitelist to the isolated login card document', () => {
    const loginCard = parseRules(LOGIN_CARD_CSS)
    expect(hasRule(loginCard, 'body', 'user-select: none')).toBe(true)
    expect(hasRule(loginCard, 'button', 'user-select: none')).toBe(true)
    expect(hasRule(loginCard, 'input:not([type="checkbox"])', 'user-select: text')).toBe(true)
    expect(hasRule(loginCard, '.message[data-error="true"]', 'user-select: text')).toBe(true)
    expect(hasRule(loginCard, '#error-panel', 'user-select: text')).toBe(true)
  })
})
