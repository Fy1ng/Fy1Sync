import type { BrowserWindow } from 'electron'
import type { ApiResult } from '../src/app/apiClient'
import type { WindowState } from './contracts'
import type { WindowMode } from './workspaceContracts'
import { isAppDocument } from './security'

const windowTitleTags = new WeakMap<BrowserWindow, string>()

export type WindowTitleRole = 'main' | 'start' | 'player' | 'pip' | 'popout' | 'chat-popout'

export function resolveWindowTitleTag(
  env: NodeJS.ProcessEnv = process.env,
  isPackaged = false,
): string | undefined {
  if (isPackaged) return undefined
  const raw = env.STREAM_SYNC_WINDOW_TAG?.trim()
  return raw ? raw.slice(0, 48) : undefined
}

export function resolveWindowMode(env: NodeJS.ProcessEnv = process.env): WindowMode {
  return env.STREAM_SYNC_WINDOW_MODE === 'split' ? 'split' : 'single'
}

export function formatWindowTitle(role: WindowTitleRole, tag?: string): string {
  const base = tag ? `Fy1Sync [${tag}]` : 'Fy1Sync'
  if (role === 'start') return `${base} - 开始菜单`
  if (role === 'player') return `${base} - 播放画面`
  if (role === 'pip') return `${base} - 画中画`
  if (role === 'popout') return `${base} - 副画面`
  if (role === 'chat-popout') return `${base} - 弹幕悬浮窗`
  return base
}

export function setWindowTitleTag(win: BrowserWindow, tag: string | undefined): void {
  if (tag) windowTitleTags.set(win, tag)
  else windowTitleTags.delete(win)
}

export function getWindowState(win: BrowserWindow): WindowState {
  const titleTag = windowTitleTags.get(win)
  return {
    maximized: win.isMaximized(),
    fullscreen: win.isFullScreen(),
    focused: win.isFocused(),
    ...(titleTag ? { titleTag } : {}),
  }
}

export function invokeWindowMethod(win: BrowserWindow | null, method: 'windowControl' | 'getWindowState',
  args: unknown): ApiResult<WindowState> {
  const descriptor = args && typeof args === 'object' && !Array.isArray(args) && Reflect.ownKeys(args).length === 1
    ? Object.getOwnPropertyDescriptor(args, 'action') : undefined
  const action: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined
  if (method === 'getWindowState' ? args !== undefined : !['minimize', 'toggle-maximize', 'exit-fullscreen', 'close'].includes(action as string)) {
    return { ok: false, code: 'invalid-arguments', message: '窗口控制参数无效' }
  }
  if (!win || win.isDestroyed()) return { ok: false, code: 'not-available', message: '窗口已关闭或不可用' }
  if (method === 'getWindowState') return { ok: true, value: getWindowState(win) }
  if (action === 'close') {
    // close() may destroy the native window synchronously. Preserve its last live state,
    // and let the existing close/before-quit handlers own cancellation and cleanup.
    const state = getWindowState(win)
    win.close()
    return { ok: true, value: state }
  }
  if (action === 'minimize') win.minimize()
  else if (action === 'exit-fullscreen') {
    if (typeof win.isFullScreen === 'function' && win.isFullScreen() && typeof win.setFullScreen === 'function') {
      win.setFullScreen(false)
    }
  } else if (win.isMaximized()) win.unmaximize()
  else win.maximize()
  return { ok: true, value: getWindowState(win) }
}

/** Only the main window opts into state notifications; PiP keeps its native chrome. */
export function subscribeWindowState(win: BrowserWindow): () => void {
  const contents = win.webContents
  const emitter: NodeJS.EventEmitter = win
  const events = [
    'maximize', 'unmaximize',
    'enter-full-screen', 'leave-full-screen',
    'enter-html-full-screen', 'leave-html-full-screen',
    'focus', 'blur',
  ] as const
  let active = true
  const publish = () => {
    try {
      if (active && !win.isDestroyed() && !contents.isDestroyed() && isAppDocument(contents.mainFrame.url)) {
        contents.send('stream-syncer:window-state', getWindowState(win))
      }
    } catch { /* Native destruction/navigation may race a queued window event. */ }
  }
  const release = () => {
    if (!active) return
    active = false
    for (const event of events) emitter.removeListener(event, publish)
    win.removeListener('closed', release)
    contents.removeListener('destroyed', release)
  }
  if (win.isDestroyed() || contents.isDestroyed()) return release
  for (const event of events) emitter.on(event, publish)
  win.once('closed', release)
  contents.once('destroyed', release)
  return release
}
