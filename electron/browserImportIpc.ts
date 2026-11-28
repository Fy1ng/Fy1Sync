import type { IpcMain, WebContents } from 'electron'
import { trustedSender } from './ipc'
import { BrowserImportError } from './browserImportError'
import type { BrowserLoginImport } from './browserLoginImport'

export type BrowserImportOwnerSource = WebContents | (() => readonly WebContents[])

export function installBrowserImportIpc(
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>,
  owners: BrowserImportOwnerSource,
  imports: BrowserLoginImport,
): () => void {
  const channel = 'stream-syncer:browser-import-invoke'
  let disposed = false
  let trackedOwner: WebContents | null = null
  let trackedDetach: (() => void) | null = null
  let inFlightOwner: WebContents | null = null
  let inFlightToken = 0
  let inFlightCount = 0
  let sessionToken = 0
  const currentOwners = (): readonly WebContents[] => (typeof owners === 'function' ? owners() : [owners])
  const matchSender = (event: Parameters<typeof trustedSender>[0]): WebContents | null => {
    if (disposed) return null
    for (const candidate of currentOwners()) {
      if (trustedSender(event, candidate)) return candidate
    }
    return null
  }
  const release = (expectedOwner?: WebContents, expectedToken?: number) => {
    if (expectedOwner !== undefined && trackedOwner !== expectedOwner) return
    if (expectedToken !== undefined && sessionToken !== expectedToken) return
    sessionToken++
    inFlightOwner = null
    inFlightCount = 0
    trackedDetach?.()
    trackedDetach = null
    trackedOwner = null
    imports.release()
  }
  const trackOwner = (next: WebContents) => {
    if (trackedOwner === next) return
    trackedDetach?.()
    trackedOwner = next
    const navigation = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame) release(next)
    }
    const destroyed = () => { release(next) }
    next.on('did-start-navigation', navigation)
    next.once('destroyed', destroyed)
    trackedDetach = () => {
      next.removeListener('did-start-navigation', navigation)
      next.removeListener('destroyed', destroyed)
    }
  }
  if (typeof owners !== 'function') trackOwner(owners)

  ipc.handle(channel, async (event, method: unknown, args: unknown) => {
    const caller = matchSender(event)
    if (!caller) return { ok: false, code: 'forbidden', message: '仅允许应用主窗口从浏览器导入账号' }
    if (method === 'listBrowserImportProfiles') {
      if (args !== undefined) return { ok: false, code: 'browser-import-invalid-request', message: new BrowserImportError('browser-import-invalid-request').message }
      try {
        const value = await imports.sources()
        if (!matchSender(event)) return { ok: false, code: 'forbidden', message: '导入窗口已关闭' }
        return { ok: true, value }
      } catch (error) {
        const safe = error instanceof BrowserImportError ? error : new BrowserImportError('browser-import-verification-failed')
        return { ok: false, code: safe.code, message: safe.message }
      }
    }
    if (method === 'cancelBrowserImport') {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'id')) {
        return { ok: false, code: 'browser-import-invalid-request', message: new BrowserImportError('browser-import-invalid-request').message }
      }
      if (trackedOwner && trackedOwner !== caller && !trackedOwner.isDestroyed()) {
        return { ok: false, code: 'browser-import-busy', message: '另一个窗口正在导入浏览器账号，请先完成或取消' }
      }
      try {
        const value = imports.cancel((args as { id: unknown }).id)
        if (!matchSender(event)) return { ok: false, code: 'forbidden', message: '导入窗口已关闭' }
        return { ok: true, value }
      } catch (error) {
        const safe = error instanceof BrowserImportError ? error : new BrowserImportError('browser-import-verification-failed')
        return { ok: false, code: safe.code, message: safe.message }
      }
    }
    if (method !== 'previewBrowserLogins' && method !== 'previewManualCookies' && method !== 'importBrowserLogins' && method !== 'closeImportBrowser') {
      return { ok: false, code: 'browser-import-invalid-request', message: new BrowserImportError('browser-import-invalid-request').message }
    }
    if (inFlightOwner && inFlightOwner !== caller && !inFlightOwner.isDestroyed()) {
      return { ok: false, code: 'browser-import-busy', message: '另一个窗口正在导入浏览器账号，请先完成或取消' }
    }
    if (trackedOwner && trackedOwner !== caller) {
      if (!trackedOwner.isDestroyed() && imports.hasActiveSession()) {
        return { ok: false, code: 'browser-import-busy', message: '另一个窗口正在导入浏览器账号，请先完成或取消' }
      }
      release()
    }
    trackOwner(caller)
    const token = sessionToken
    inFlightOwner = caller
    inFlightToken = token
    inFlightCount++
    try {
      let value: unknown
      if (method === 'previewBrowserLogins') value = await imports.scan(args)
      else if (method === 'previewManualCookies') value = await imports.previewManual(args)
      else if (method === 'importBrowserLogins') value = await imports.apply(args)
      else value = await imports.closeBrowser(args)
      if (!matchSender(event) || trackedOwner !== caller || sessionToken !== token) {
        release(caller, token)
        return { ok: false, code: 'forbidden', message: '导入窗口已关闭' }
      }
      return { ok: true, value }
    } catch (error) {
      const safe = error instanceof BrowserImportError ? error : new BrowserImportError('browser-import-verification-failed')
      return { ok: false, code: safe.code, message: safe.message }
    } finally {
      if (inFlightOwner === caller && inFlightToken === token) {
        inFlightCount = Math.max(0, inFlightCount - 1)
        if (inFlightCount === 0) inFlightOwner = null
      }
    }
  })
  return () => {
    disposed = true
    release()
    ipc.removeHandler(channel)
  }
}
