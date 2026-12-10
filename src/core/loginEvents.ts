import type { LoginPlatform } from '../../electron/cookies'

export const LOGIN_STATE_CHANGED_EVENT = 'fy1sync:login-state-changed'
const LOGIN_CHANNEL_NAME = 'fy1sync:login-state-changed'
const windowInstanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export interface LoginStateChange {
  platforms?: readonly LoginPlatform[]
  action?: 'login' | 'import' | 'logout' | 'account'
  accountId?: string
}

interface BroadcastLoginPayload {
  origin: string
  change: LoginStateChange
}

let sharedChannel: BroadcastChannel | null | undefined

function loginChannel(): BroadcastChannel | null {
  if (sharedChannel !== undefined) return sharedChannel
  if (typeof BroadcastChannel !== 'function') {
    sharedChannel = null
    return null
  }
  try {
    sharedChannel = new BroadcastChannel(LOGIN_CHANNEL_NAME)
  } catch {
    sharedChannel = null
  }
  return sharedChannel
}

export function notifyLoginStateChanged(
  platforms?: readonly LoginPlatform[],
  action?: LoginStateChange['action'],
  accountId?: string,
): void {
  if (typeof window === 'undefined') return
  const detail: LoginStateChange = {
    ...(platforms ? { platforms: [...platforms] } : {}),
    ...(action ? { action } : {}),
    ...(accountId ? { accountId } : {}),
  }
  window.dispatchEvent(new CustomEvent<LoginStateChange>(LOGIN_STATE_CHANGED_EVENT, { detail }))
  try {
    loginChannel()?.postMessage({ origin: windowInstanceId, change: detail } satisfies BroadcastLoginPayload)
  } catch {
    /* Cross-window broadcast is best-effort. */
  }
}

export function subscribeLoginStateChanged(listener: (change: LoginStateChange) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<LoginStateChange | undefined>).detail
    listener(detail && typeof detail === 'object' ? detail : {})
  }
  window.addEventListener(LOGIN_STATE_CHANGED_EVENT, handler)
  let remote: BroadcastChannel | null = null
  const onMessage = (event: MessageEvent<BroadcastLoginPayload | undefined>): void => {
    const payload = event.data
    if (!payload || typeof payload !== 'object' || payload.origin === windowInstanceId) return
    listener(payload.change && typeof payload.change === 'object' ? payload.change : {})
  }
  if (typeof BroadcastChannel === 'function') {
    try {
      remote = new BroadcastChannel(LOGIN_CHANNEL_NAME)
      remote.addEventListener('message', onMessage)
    } catch {
      remote = null
    }
  }
  return () => {
    window.removeEventListener(LOGIN_STATE_CHANGED_EVENT, handler)
    if (remote) {
      remote.removeEventListener('message', onMessage)
      try { remote.close() } catch { /* Ignore close errors. */ }
    }
  }
}
