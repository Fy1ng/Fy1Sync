export const APP_URL = 'app://app/'
export const START_URL = 'app://app/start'
export const PLAYER_URL = 'app://app/player'
export const SECONDARY_POPOUT_PATH = '/secondary-preview'
export const CHAT_POPOUT_PATH = '/chat-popout'
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' blob:", "media-src 'self' blob: data:", "worker-src 'self' blob:",
  "img-src 'self' data: blob:", "font-src 'self'", "object-src 'none'",
  "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "frame-ancestors 'none'",
].join('; ')

export function isAppOrigin(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'app:' && url.hostname === 'app' && !url.port && !url.username && !url.password
  } catch { return false }
}
export function isAppDocument(raw: string): boolean {
  if (!isAppOrigin(raw)) return false
  return ['/', '/index.html', '/pip', '/pip/', '/start', '/start/', '/player', '/player/'].includes(new URL(raw).pathname)
}
export function isPlayerDocument(raw: string): boolean {
  if (!isAppOrigin(raw)) return false
  try {
    return ['/', '/index.html', '/player', '/player/'].includes(new URL(raw).pathname)
  } catch { return false }
}
export function isSecondaryPopoutDocument(raw: string): boolean {
  if (!isAppOrigin(raw)) return false
  try {
    const pathname = new URL(raw).pathname
    return pathname === SECONDARY_POPOUT_PATH || pathname === `${SECONDARY_POPOUT_PATH}/`
  } catch { return false }
}
export function isChatPopoutDocument(raw: string): boolean {
  if (!isAppOrigin(raw)) return false
  try {
    const url = new URL(raw)
    if (url.search !== '') return false
    const pathname = url.pathname
    return pathname === CHAT_POPOUT_PATH || pathname === `${CHAT_POPOUT_PATH}/`
  } catch { return false }
}

/** Only fullscreen and sanitized clipboard writes are needed, scoped to trusted app main frames. */
export function allowsAppPermission(permission: string, context: {
  trustedWindow: boolean
  documentUrl: string
  requestingUrl?: string
  requestingOrigin?: string
  isMainFrame?: boolean
}): boolean {
  if (!context.trustedWindow || context.isMainFrame !== true) return false
  if (context.requestingOrigin !== undefined && !isAppOrigin(context.requestingOrigin)) return false
  if (typeof context.requestingUrl !== 'string') return false
  if ((permission === 'fullscreen' || permission === 'clipboard-sanitized-write')
    && isAppDocument(context.documentUrl)
    && isAppDocument(context.requestingUrl)) {
    return true
  }
  if (permission === 'fullscreen'
    && isSecondaryPopoutDocument(context.documentUrl)
    && isSecondaryPopoutDocument(context.requestingUrl)) {
    return true
  }
  return permission === 'clipboard-sanitized-write'
    && isChatPopoutDocument(context.documentUrl)
    && isChatPopoutDocument(context.requestingUrl)
}
