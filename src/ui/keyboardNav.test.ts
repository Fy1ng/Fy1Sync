import { afterEach, describe, expect, it } from 'vitest'
import { installKeyboardNavModality } from './keyboardNav'

let cleanup: (() => void) | null = null

afterEach(() => {
  cleanup?.()
  cleanup = null
  delete document.documentElement.dataset.keyboardNav
})

describe('keyboard navigation modality', () => {
  it('enables keyboard-nav only on navigation keys and ignores CapsLock, Shift, Enter, and IME keys', () => {
    cleanup = installKeyboardNavModality(window)
    expect(document.documentElement.dataset.keyboardNav).toBeUndefined()

    for (const key of ['CapsLock', 'Shift', 'Control', 'Alt', 'Meta', 'Enter', ' ', 'a']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      expect(document.documentElement.dataset.keyboardNav).toBeUndefined()
    }

    const imeTab = new KeyboardEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true })
    window.dispatchEvent(imeTab)
    expect(document.documentElement.dataset.keyboardNav).toBeUndefined()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(document.documentElement.dataset.keyboardNav).toBe('true')

    window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(document.documentElement.dataset.keyboardNav).toBeUndefined()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.documentElement.dataset.keyboardNav).toBe('true')

    window.dispatchEvent(new Event('blur'))
    expect(document.documentElement.dataset.keyboardNav).toBeUndefined()
  })
})
