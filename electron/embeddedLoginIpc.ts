import type { IpcMain, WebContents } from 'electron'
import { trustedSender } from './ipc'
import { isAppDocument } from './security'
import { loginAttemptId, loginViewport } from './embeddedLoginPolicy'
import type { EmbeddedLoginController } from './embeddedLogin'

export type EmbeddedLoginOwnerSource = WebContents | (() => readonly WebContents[])

/** Remote login frames never enter this owner-scoped IPC boundary. */
export function installEmbeddedLoginIpc(
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>,
  owners: EmbeddedLoginOwnerSource,
  controller: Pick<EmbeddedLoginController, 'state' | 'subscribe' | 'setViewport' | 'cancel' | 'retry' | 'back'> & {
    ownerWebContentsId?: () => number | null
  },
): () => void {
  let disposed = false
  let lastNotifiedOwner: WebContents | null = null
  const currentOwners = (): readonly WebContents[] => (typeof owners === 'function' ? owners() : [owners])
  const usable = (contents: WebContents | null | undefined): contents is WebContents => {
    try {
      return !disposed && !!contents && !contents.isDestroyed() && isAppDocument(contents.mainFrame.url)
    } catch {
      return false
    }
  }
  const activeOwner = (): WebContents | null => {
    const list = currentOwners()
    const ownerId = controller.ownerWebContentsId?.()
    if (ownerId !== null && ownerId !== undefined) {
      return list.find(candidate => !candidate.isDestroyed() && candidate.id === ownerId) ?? null
    }
    return list.length === 1 ? list[0]! : null
  }
  const sendState = (target: WebContents | null, value: ReturnType<typeof controller.state>): void => {
    if (!usable(target)) return
    try { target.send('stream-syncer:embedded-login', value) } catch { /* Target destroyed concurrently. */ }
  }
  const release = controller.subscribe(state => {
    if (disposed) return
    if (state === null) {
      sendState(lastNotifiedOwner, null)
      lastNotifiedOwner = null
      return
    }
    const target = activeOwner()
    if (lastNotifiedOwner && lastNotifiedOwner !== target) sendState(lastNotifiedOwner, null)
    lastNotifiedOwner = target
    sendState(target, state)
  })
  const invalid = () => ({ ok: false as const, code: 'invalid-arguments', message: '登录卡片参数无效' })
  const denied = () => ({ ok: false as const, code: 'forbidden', message: '仅允许应用主窗口控制登录卡片' })
  const matchSender = (event: Parameters<typeof trustedSender>[0]): WebContents | null => {
    if (disposed) return null
    for (const candidate of currentOwners()) {
      if (usable(candidate) && trustedSender(event, candidate)) return candidate
    }
    return null
  }
  ipc.handle('stream-syncer:embedded-login-invoke', async (event, method: unknown, args: unknown) => {
    const caller = matchSender(event)
    if (!caller) return denied()
    const ownerId = controller.ownerWebContentsId?.()
    const ownsActive = ownerId === null || ownerId === undefined || caller.id === ownerId
    if (method === 'getEmbeddedLogin') {
      if (args !== undefined) return invalid()
      const state = controller.state()
      return { ok: true, value: state !== null && !ownsActive ? null : state }
    }
    if (!ownsActive) return denied()
    if (method === 'setEmbeddedLoginViewport') {
      const viewport = loginViewport(args)
      if (!viewport) return invalid()
      controller.setViewport(viewport)
      return { ok: true, value: { ok: true } }
    }
    if (method !== 'cancelEmbeddedLogin' && method !== 'retryEmbeddedLogin' && method !== 'backEmbeddedLogin') return invalid()
    const id = loginAttemptId(args)
    if (!id) return invalid()
    try {
      if (method === 'cancelEmbeddedLogin') await controller.cancel(id)
      else if (method === 'backEmbeddedLogin') await controller.back(id)
      else await controller.retry(id)
      return matchSender(event) === caller ? { ok: true, value: { ok: true } } : denied()
    } catch { return { ok: false, code: 'login-failed', message: '登录页面暂时不可用，请重试' } }
  })
  return () => { disposed = true; lastNotifiedOwner = null; release(); ipc.removeHandler('stream-syncer:embedded-login-invoke') }
}
