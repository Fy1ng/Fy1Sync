/**
 * Independent floating OS window for the danmaku drawer (`/chat-popout`).
 *
 * Uses the same hardened same-origin `window.open` + React `createPortal` pattern as
 * `SecondaryPopout.tsx`, sharing the parent Studio's live danmaku connection, virtualized
 * feed, composers, and action providers without opening duplicate sockets or attaching a
 * preload bridge to the child window.
 *
 * Stylesheets from the parent `document.head` are mirrored into the child window so all
 * Studio tokens, fonts, popovers, badges, and composers render identically.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatPopoutWindowState } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { isMacOS } from '../app/platform'
import { AppLogoMark } from './AppLogoMark'
import { Icon } from './kit'
import { TooltipLayer, TOOLTIP_POPOUT_CSS } from './TooltipLayer'

export const CHAT_POPOUT_PATH = '/chat-popout'
export const CHAT_POPOUT_FRAME = 'fy1sync-chat-popout'
export const CHAT_POPOUT_ROOT_ID = 'chat-popout-root'
export const CHAT_POPOUT_READY_EVENT = 'fy1sync:chat-popout-ready'

const INITIAL_CHAT_WINDOW_STATE: ChatPopoutWindowState = {
  maximized: false,
  fullscreen: false,
  focused: true,
  alwaysOnTop: false,
}

function isValidChatWindowState(value: unknown): value is ChatPopoutWindowState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (
    typeof rec.maximized !== 'boolean'
    || typeof rec.fullscreen !== 'boolean'
    || typeof rec.focused !== 'boolean'
    || typeof rec.alwaysOnTop !== 'boolean'
  ) {
    return false
  }
  return rec.titleTag === undefined || typeof rec.titleTag === 'string'
}

export function formatChatPopoutDocumentTitle(roomName: string | null, titleTag?: string): string {
  const normalizedTag = titleTag?.trim()
  const roomSuffix = roomName ? `弹幕悬浮窗 · ${roomName}` : '弹幕悬浮窗'
  return normalizedTag ? `Fy1Sync [${normalizedTag}] - ${roomSuffix}` : `Fy1Sync - ${roomSuffix}`
}

const CHAT_POPOUT_SHELL_STYLES = `
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--ink, #0d0d0f);
    color: var(--chalk, #f3f0ea);
  }
  #root {
    display: none;
  }
  #${CHAT_POPOUT_ROOT_ID} {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--ink, #0d0d0f);
  }
  .chat-popout-shell {
    position: relative;
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--ink, #0d0d0f);
  }
  .chat-popout-titlebar {
    height: 32px;
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 0 0 10px;
    background: var(--ink, #0d0d0f);
    border-bottom: 1px solid rgb(255 255 255 / 8%);
    color: var(--ash, #9a9893);
    font: 500 12px/1 var(--cjk, sans-serif);
    -webkit-app-region: drag;
    user-select: none;
  }
  .chat-popout-titlebar[data-platform='mac'] {
    padding-left: 78px;
    padding-right: 10px;
  }
  .chat-popout-titlebar[data-focused='false'] > * {
    opacity: 0.6;
  }
  .chat-popout-info {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }
  .chat-popout-mark {
    display: block;
    width: 16px;
    height: 16px;
    flex: none;
  }
  .chat-popout-badge {
    flex: none;
    padding: 2px 6px;
    border-radius: 4px;
    background: var(--chalk, #f3f0ea);
    color: var(--ink, #0d0d0f);
    font-size: 11px;
    font-weight: 700;
    line-height: 1.2;
  }
  .chat-popout-room {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--chalk, #f3f0ea);
    font-size: 12px;
  }
  .chat-popout-tag {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 140px;
    padding: 1px 6px;
    border-radius: 4px;
    border: 1px solid rgb(240 176 63 / 42%);
    background: rgb(240 176 63 / 14%);
    color: #f4c66b;
    font-size: 10px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .chat-popout-right {
    display: flex;
    align-items: center;
    height: 100%;
    flex: none;
    margin-left: auto;
    -webkit-app-region: no-drag;
  }
  .chat-popout-tools {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 4px;
    -webkit-app-region: no-drag;
  }
  .chat-popout-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 24px;
    padding: 0 7px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: #c7c4be;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
    -webkit-app-region: no-drag;
    transition: background 90ms linear, color 90ms linear;
  }
  .chat-popout-btn:hover {
    background: rgb(255 255 255 / 10%);
    color: var(--chalk, #f3f0ea);
  }
  .chat-popout-btn.is-active {
    background: rgb(243 240 234 / 16%);
    color: var(--chalk, #f3f0ea);
  }
  .chat-popout-btn .icon {
    width: 13px;
    height: 13px;
    display: block;
    flex: none;
  }
  .chat-popout-sep {
    width: 1px;
    height: 14px;
    background: rgb(255 255 255 / 12%);
    margin: 0 2px;
  }
  .chat-popout-controls {
    display: flex;
    height: 100%;
    -webkit-app-region: no-drag;
  }
  .chat-popout-caption {
    display: grid;
    place-items: center;
    width: 40px;
    height: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--chalk, #f3f0ea);
    cursor: pointer;
    -webkit-app-region: no-drag;
    transition: background 90ms linear;
  }
  .chat-popout-caption svg {
    width: 10px;
    height: 10px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  .chat-popout-caption.is-close svg {
    width: 13px;
    height: 13px;
    stroke-width: 1.7;
    shape-rendering: geometricPrecision;
  }
  .chat-popout-caption:hover {
    background: rgb(255 255 255 / 10%);
  }
  .chat-popout-caption.is-close:hover {
    color: #fff;
    background: #c42b1c;
  }
  .chat-popout-body {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .chat-popout-body .drawer {
    position: relative;
    width: 100% !important;
    height: 100% !important;
    max-width: none !important;
    border-left: 0 !important;
    flex: 1 1 auto;
    min-height: 0;
  }
  ${TOOLTIP_POPOUT_CSS}
`

function mirrorParentStyles(childWindow: Window): () => void {
  const parentDoc = window.document
  const childDoc = childWindow.document
  const mirrored = new Map<Node, Node>()

  const syncNode = (source: Element): void => {
    if (source.tagName !== 'STYLE' && !(source.tagName === 'LINK' && source.getAttribute('rel') === 'stylesheet')) {
      return
    }
    const existing = mirrored.get(source)
    if (existing && existing.parentNode) {
      if (source.tagName === 'STYLE' && existing.textContent !== source.textContent) {
        existing.textContent = source.textContent
      }
      return
    }
    const clone = childDoc.createElement(source.tagName.toLowerCase())
    for (const attr of Array.from(source.attributes)) {
      clone.setAttribute(attr.name, attr.value)
    }
    if (source.tagName === 'STYLE') {
      clone.textContent = source.textContent
    }
    clone.setAttribute('data-chat-popout-mirror', 'true')
    const shellStyle = childDoc.getElementById('chat-popout-shell-style')
    if (shellStyle && shellStyle.parentNode === childDoc.head) {
      childDoc.head.insertBefore(clone, shellStyle)
    } else {
      childDoc.head.appendChild(clone)
    }
    mirrored.set(source, clone)
  }

  // Copy html/body theme classes and attributes.
  try {
    childDoc.documentElement.className = parentDoc.documentElement.className
    for (const attr of Array.from(parentDoc.documentElement.attributes)) {
      if (attr.name.startsWith('data-')) childDoc.documentElement.setAttribute(attr.name, attr.value)
    }
    childDoc.body.className = parentDoc.body.className
  } catch { /* Ignore closed document. */ }

  for (const el of Array.from(parentDoc.head.children)) syncNode(el)

  if (typeof MutationObserver === 'undefined') return () => {}
  const observer = new MutationObserver((mutations) => {
    try {
      if (childWindow.closed) return
      for (const mutation of mutations) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node instanceof Element) syncNode(node)
        }
        for (const node of Array.from(mutation.removedNodes)) {
          const clone = mirrored.get(node)
          if (clone) {
            clone.parentNode?.removeChild(clone)
            mirrored.delete(node)
          }
        }
        if (mutation.type === 'characterData' && mutation.target.parentElement) {
          syncNode(mutation.target.parentElement)
        }
      }
    } catch { /* Child window may be closing. */ }
  })
  observer.observe(parentDoc.head, { childList: true, subtree: true, characterData: true })
  return () => observer.disconnect()
}

function ensureChatPopoutMount(childWindow: Window, title: string): HTMLDivElement | null {
  try {
    const doc = childWindow.document
    if (!doc.body || !doc.head) return null
    doc.title = title
    let style = doc.getElementById('chat-popout-shell-style') as HTMLStyleElement | null
    if (!style) {
      style = doc.createElement('style')
      style.id = 'chat-popout-shell-style'
      style.textContent = CHAT_POPOUT_SHELL_STYLES
      doc.head.appendChild(style)
    } else if (style.textContent !== CHAT_POPOUT_SHELL_STYLES) {
      style.textContent = CHAT_POPOUT_SHELL_STYLES
    }
    let mount = doc.getElementById(CHAT_POPOUT_ROOT_ID) as HTMLDivElement | null
    if (!mount) {
      mount = doc.createElement('div')
      mount.id = CHAT_POPOUT_ROOT_ID
      doc.body.appendChild(mount)
    }
    return mount
  } catch {
    return null
  }
}

function ChatPopoutShell({
  attachmentId,
  isCurrentAttachment,
  roomName,
  titleTag,
  childWindow,
  onDock,
  children,
}: {
  attachmentId: number
  isCurrentAttachment: (id: number) => boolean
  roomName: string | null
  titleTag?: string
  childWindow: Window
  onDock: (attachmentId: number) => void
  children: React.ReactNode
}): React.ReactNode {
  const mac = isMacOS()
  const [controlsAvailable, setControlsAvailable] = useState(false)
  const [windowState, setWindowState] = useState<ChatPopoutWindowState>(INITIAL_CHAT_WINDOW_STATE)
  const [domFocused, setDomFocused] = useState(() => {
    try { return typeof childWindow.document.hasFocus === 'function' ? childWindow.document.hasFocus() : true }
    catch { return true }
  })
  const pushRevisionRef = useRef(0)
  const isCurrentRef = useRef(isCurrentAttachment)
  isCurrentRef.current = isCurrentAttachment

  const applyState = useCallback((next: ChatPopoutWindowState) => {
    setWindowState((prev) =>
      prev.maximized === next.maximized
      && prev.fullscreen === next.fullscreen
      && prev.focused === next.focused
      && prev.alwaysOnTop === next.alwaysOnTop
      && prev.titleTag === next.titleTag
        ? prev
        : next,
    )
  }, [])

  useEffect(() => {
    let live = true
    const reqPushRev = pushRevisionRef.current
    const off = apiClient.subscribeFeatures((event) => {
      if (!live || !isCurrentRef.current(attachmentId)) return
      if (event.topic !== 'chat-popout-window-state') return
      if (event.data === null) {
        pushRevisionRef.current += 1
        setControlsAvailable(false)
        return
      }
      if (isValidChatWindowState(event.data)) {
        pushRevisionRef.current += 1
        setControlsAvailable(true)
        applyState(event.data)
      }
    })
    void apiClient.feature('getChatPopoutWindowState', undefined).then((result) => {
      if (!live || !isCurrentRef.current(attachmentId) || pushRevisionRef.current !== reqPushRev) return
      if (!result.ok || result.value === null) {
        setControlsAvailable(false)
        return
      }
      if (isValidChatWindowState(result.value)) {
        setControlsAvailable(true)
        applyState(result.value)
      }
    })
    return () => { live = false; off() }
  }, [applyState, attachmentId])

  const effectiveTitleTag = windowState.titleTag ?? titleTag
  const effectiveFocused = controlsAvailable ? windowState.focused : domFocused

  useEffect(() => {
    try {
      childWindow.document.title = formatChatPopoutDocumentTitle(roomName, effectiveTitleTag)
    } catch { /* Closing. */ }
  }, [childWindow, effectiveTitleTag, roomName])

  useEffect(() => {
    const onFocus = (): void => setDomFocused(true)
    const onBlur = (): void => setDomFocused(false)
    try {
      childWindow.addEventListener('focus', onFocus)
      childWindow.addEventListener('blur', onBlur)
    } catch { return }
    return () => {
      try {
        childWindow.removeEventListener('focus', onFocus)
        childWindow.removeEventListener('blur', onBlur)
      } catch { /* Closed. */ }
    }
  }, [childWindow])

  const sendControl = (action: 'minimize' | 'toggle-maximize' | 'toggle-always-on-top' | 'close'): void => {
    if (!controlsAvailable) {
      if (action === 'close') onDock(attachmentId)
      return
    }
    void apiClient.feature('controlChatPopoutWindow', { action }).then((result) => {
      if (result.ok && isValidChatWindowState(result.value)) applyState(result.value)
    })
  }

  return (
    <div className="chat-popout-shell">
      <header
        className="chat-popout-titlebar"
        data-platform={mac ? 'mac' : 'win'}
        data-focused={effectiveFocused ? 'true' : 'false'}
        onDoubleClick={(event) => {
          if (event.target instanceof Element && event.target.closest('button')) return
          sendControl('toggle-maximize')
        }}
      >
        <div className="chat-popout-info">
          <AppLogoMark className="chat-popout-mark" />
          <span className="chat-popout-badge">弹幕</span>
          <span className="chat-popout-room">{roomName ? `房间 ${roomName}` : '悬浮窗'}</span>
          {effectiveTitleTag && <span className="chat-popout-tag">{effectiveTitleTag}</span>}
        </div>
        <div className="chat-popout-right">
          <div className="chat-popout-tools">
            <button
              type="button"
              className={`chat-popout-btn ${windowState.alwaysOnTop ? 'is-active' : ''}`.trim()}
              aria-pressed={windowState.alwaysOnTop}
              disabled={!controlsAvailable}
              title={windowState.alwaysOnTop ? '取消窗口置顶' : '窗口置顶'}
              onClick={() => sendControl('toggle-always-on-top')}
            >
              <Icon name="pin" />
              <span>{windowState.alwaysOnTop ? '已置顶' : '置顶'}</span>
            </button>
            <button
              type="button"
              className="chat-popout-btn"
              title="收回至主窗口右侧抽屉"
              onClick={() => onDock(attachmentId)}
            >
              <Icon name="dockBack" />
              <span>收回</span>
            </button>
          </div>
          {!mac && (
            <>
              <span className="chat-popout-sep" aria-hidden="true" />
              <div className="chat-popout-controls">
                <button
                  type="button"
                  className="chat-popout-caption"
                  aria-label="最小化弹幕悬浮窗"
                  title="最小化"
                  onClick={() => sendControl('minimize')}
                >
                  <svg viewBox="0 0 10 10" aria-hidden="true"><line x1="0" y1="5" x2="10" y2="5" /></svg>
                </button>
                <button
                  type="button"
                  className="chat-popout-caption"
                  aria-label={windowState.maximized ? '还原弹幕悬浮窗' : '最大化弹幕悬浮窗'}
                  title={windowState.maximized ? '还原' : '最大化'}
                  onClick={() => sendControl('toggle-maximize')}
                >
                  {windowState.maximized ? (
                    <svg viewBox="0 0 10 10" aria-hidden="true">
                      <rect x="0.5" y="2.5" width="7" height="7" />
                      <path d="M2.5 2.5V0.5H9.5V7.5H7.5" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" /></svg>
                  )}
                </button>
                <button
                  type="button"
                  className="chat-popout-caption is-close"
                  aria-label="关闭弹幕悬浮窗并收回"
                  title="关闭并收回"
                  onClick={() => sendControl('close')}
                >
                  <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2L10 10M10 2L2 10" /></svg>
                </button>
              </div>
            </>
          )}
        </div>
      </header>
      <div className="studio chat-popout-body">
        {children}
      </div>
      <TooltipLayer targetWindow={childWindow} />
    </div>
  )
}

export interface ChatPopoutHandle {
  open: boolean
  attached: boolean
  childWindow: Window | null
  openPopout: () => boolean
  closePopout: (options?: { suppressDockBack?: boolean }) => void
  focusPopout: () => void
  renderPortal: (content: React.ReactNode) => React.ReactNode
}

interface AttachedChatPopout {
  id: number
  win: Window
  mount: HTMLDivElement
  cleanup: () => void
}

export function useChatPopout({
  roomName,
  onDockBack,
}: {
  roomName: string | null
  onDockBack: () => void
}): ChatPopoutHandle {
  const [attached, setAttached] = useState<AttachedChatPopout | null>(null)
  const [pendingOpen, setPendingOpen] = useState(false)
  const [titleTag, setTitleTag] = useState<string | undefined>(undefined)
  const attachedRef = useRef<AttachedChatPopout | null>(null)
  const pendingRef = useRef<{ win: Window; cleanup: () => void } | null>(null)
  const nextIdRef = useRef(0)
  const closingFromCode = useRef(false)
  const roomNameRef = useRef(roomName)
  roomNameRef.current = roomName
  const titleTagRef = useRef(titleTag)
  titleTagRef.current = titleTag
  const onDockBackRef = useRef(onDockBack)
  onDockBackRef.current = onDockBack

  useEffect(() => {
    let live = true
    void apiClient.getWindowState().then((result) => {
      if (live && result.ok && result.value.titleTag) setTitleTag(result.value.titleTag)
    })
    return () => { live = false }
  }, [])

  const clearPending = useCallback(() => {
    const pending = pendingRef.current
    pendingRef.current = null
    pending?.cleanup()
  }, [])

  const detach = useCallback((notifyDockBack: boolean, expectedId?: number) => {
    if (expectedId !== undefined) {
      const current = attachedRef.current
      if (!current || current.id !== expectedId) return
      attachedRef.current = null
      current.cleanup()
      setAttached(null)
      if (notifyDockBack) onDockBackRef.current()
      return
    }
    clearPending()
    setPendingOpen(false)
    const current = attachedRef.current
    if (!current) {
      if (notifyDockBack) onDockBackRef.current()
      return
    }
    attachedRef.current = null
    current.cleanup()
    setAttached(null)
    if (notifyDockBack) onDockBackRef.current()
  }, [clearPending])

  const closeAttachment = useCallback((expectedId: number) => {
    const current = attachedRef.current
    if (!current || current.id !== expectedId) return
    attachedRef.current = null
    current.cleanup()
    setAttached(null)
    closingFromCode.current = true
    try { if (!current.win.closed) current.win.close() } catch { /* Closed. */ }
    finally { closingFromCode.current = false }
    onDockBackRef.current()
  }, [])

  const closePopout = useCallback((options?: { suppressDockBack?: boolean }) => {
    const pendingWin = pendingRef.current?.win ?? null
    clearPending()
    setPendingOpen(false)
    const current = attachedRef.current
    const target = current?.win ?? pendingWin
    attachedRef.current = null
    current?.cleanup()
    setAttached(null)
    if (!target) return
    closingFromCode.current = true
    try { if (!target.closed) target.close() } catch { /* Closed. */ }
    finally { closingFromCode.current = false }
    if (!options?.suppressDockBack) onDockBackRef.current()
  }, [clearPending])

  const focusPopout = useCallback(() => {
    const target = attachedRef.current?.win ?? pendingRef.current?.win ?? null
    if (!target) return
    if (target.closed) {
      detach(true, attachedRef.current?.id)
      return
    }
    void apiClient.feature('controlChatPopoutWindow', { action: 'focus' }).catch(() => {})
    try { target.focus() } catch { /* Ignore. */ }
  }, [detach])

  const openPopout = useCallback((): boolean => {
    const existing = attachedRef.current?.win ?? pendingRef.current?.win ?? null
    if (existing && !existing.closed) {
      focusPopout()
      return true
    }
    clearPending()
    setPendingOpen(false)
    let child: Window | null = null
    try {
      child = window.open(
        CHAT_POPOUT_PATH,
        CHAT_POPOUT_FRAME,
        'width=360,height=640,resizable=yes,menubar=no,toolbar=no,location=no,status=no',
      )
    } catch {
      return false
    }
    if (!child || child.closed) return false

    const isCommitted = (win: Window, staleDoc?: Document | null): boolean => {
      try {
        return !win.closed
          && (!staleDoc || win.document !== staleDoc)
          && win.location.pathname.replace(/\/+$/, '') === CHAT_POPOUT_PATH
          && win.document.body !== null
      } catch {
        return false
      }
    }

    const commit = (win: Window): boolean => {
      if (win.closed) return false
      const mount = ensureChatPopoutMount(win, formatChatPopoutDocumentTitle(roomNameRef.current, titleTagRef.current))
      if (!mount) return false
      const stopMirror = mirrorParentStyles(win)
      const id = ++nextIdRef.current
      let cleaned = false
      const onChildUnload = (): void => {
        if (closingFromCode.current) return
        detach(true, id)
      }
      const onChildPageHide = (): void => {
        if (closingFromCode.current) return
        detach(true, id)
      }
      const closeWatch = window.setInterval(() => {
        if (win.closed) detach(true, id)
      }, 400)
      try {
        win.addEventListener('beforeunload', onChildUnload)
        win.addEventListener('pagehide', onChildPageHide)
      } catch { /* Closing. */ }
      const cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        window.clearInterval(closeWatch)
        stopMirror()
        try {
          win.removeEventListener('beforeunload', onChildUnload)
          win.removeEventListener('pagehide', onChildPageHide)
        } catch { /* Closed. */ }
      }
      clearPending()
      setPendingOpen(false)
      const next: AttachedChatPopout = { id, win, mount, cleanup }
      attachedRef.current = next
      setAttached(next)
      return true
    }

    let initialDoc: Document | null = null
    try { initialDoc = child.document } catch { initialDoc = null }
    if (isCommitted(child)) {
      return commit(child)
    }

    setPendingOpen(true)
    const targetWin = child
    let settled = false
    const tryAttach = (): void => {
      if (settled) return
      if (targetWin.closed) {
        settled = true
        clearPending()
        setPendingOpen(false)
        onDockBackRef.current()
        return
      }
      if (!isCommitted(targetWin, initialDoc)) return
      settled = true
      commit(targetWin)
    }

    const onReady = (): void => tryAttach()
    const poll = window.setInterval(tryAttach, 50)
    const timeout = window.setTimeout(() => {
      if (settled) return
      settled = true
      clearPending()
      setPendingOpen(false)
      try { if (!targetWin.closed) targetWin.close() } catch { /* Ignore. */ }
      onDockBackRef.current()
    }, 5_000)
    window.addEventListener(CHAT_POPOUT_READY_EVENT, onReady)
    try { targetWin.addEventListener('load', onReady) } catch { /* Cross-origin during initial about:blank. */ }

    pendingRef.current = {
      win: targetWin,
      cleanup: () => {
        window.clearInterval(poll)
        window.clearTimeout(timeout)
        window.removeEventListener(CHAT_POPOUT_READY_EVENT, onReady)
        try { targetWin.removeEventListener('load', onReady) } catch { /* Closed. */ }
      },
    }
    return true
  }, [clearPending, detach, focusPopout])

  // Close the child popout cleanly if the parent Studio unmounts or closes.
  useEffect(() => {
    const onParentUnload = (): void => closePopout({ suppressDockBack: true })
    window.addEventListener('beforeunload', onParentUnload)
    return () => {
      window.removeEventListener('beforeunload', onParentUnload)
      closePopout({ suppressDockBack: true })
    }
  }, [closePopout])

  const isCurrentAttachment = useCallback((id: number) => attachedRef.current?.id === id, [])
  const open = attached !== null || pendingOpen
  const renderPortal = useCallback((content: React.ReactNode): React.ReactNode => {
    if (!attached) return null
    return createPortal(
      <ChatPopoutShell
        attachmentId={attached.id}
        isCurrentAttachment={isCurrentAttachment}
        roomName={roomName}
        titleTag={titleTag}
        childWindow={attached.win}
        onDock={closeAttachment}
      >
        {content}
      </ChatPopoutShell>,
      attached.mount,
    )
  }, [attached, closeAttachment, isCurrentAttachment, roomName, titleTag])

  return {
    open,
    attached: attached !== null,
    childWindow: attached?.win ?? null,
    openPopout,
    closePopout,
    focusPopout,
    renderPortal,
  }
}
