export const APP_URL = 'app://app/'
export const START_URL = 'app://app/start'
export const PLAYER_URL = 'app://app/player'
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

/** Only fullscreen and sanitized clipboard writes are needed, scoped to trusted app main frames. */
export function allowsAppPermission(permission: string, context: {
  trustedWindow: boolean
  documentUrl: string
  requestingUrl?: string
  requestingOrigin?: string
  isMainFrame?: boolean
}): boolean {
  return (permission === 'fullscreen' || permission === 'clipboard-sanitized-write') && context.trustedWindow && context.isMainFrame === true
    && isAppDocument(context.documentUrl)
    && typeof context.requestingUrl === 'string' && isAppDocument(context.requestingUrl)
    && (context.requestingOrigin === undefined || isAppOrigin(context.requestingOrigin))
}
