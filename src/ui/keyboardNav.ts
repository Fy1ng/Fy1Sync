/**
 * Tracks whether the user is actively navigating with keyboard focus keys (`Tab`, arrows,
 * `Home`/`End`/`PageUp`/`PageDown`) vs. pointer clicks. Prevents modifier/IME keys like
 * `Shift`, `CapsLock`, or `Enter` after a mouse click from lighting up Chromium's
 * `:focus-visible` outlines on the last-clicked control.
 */

const KEYBOARD_NAV_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

export function isKeyboardNavKey(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>): boolean {
  if (event.isComposing || event.keyCode === 229) return false
  return KEYBOARD_NAV_KEYS.has(event.key)
}

export function installKeyboardNavModality(win: Window = window): () => void {
  const root = win.document?.documentElement
  if (!root) return () => {}

  const enable = (): void => {
    root.dataset.keyboardNav = 'true'
  }
  const disable = (): void => {
    delete root.dataset.keyboardNav
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (isKeyboardNavKey(event)) enable()
  }

  win.addEventListener('keydown', onKeyDown, true)
  win.addEventListener('pointerdown', disable, true)
  win.addEventListener('mousedown', disable, true)
  win.addEventListener('blur', disable)

  return () => {
    win.removeEventListener('keydown', onKeyDown, true)
    win.removeEventListener('pointerdown', disable, true)
    win.removeEventListener('mousedown', disable, true)
    win.removeEventListener('blur', disable)
    disable()
  }
}
