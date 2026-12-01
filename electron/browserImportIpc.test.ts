import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { installBrowserImportIpc } from './browserImportIpc'
import { BrowserLoginImport } from './browserLoginImport'
import { BrowserImportFixtures } from './browserImportFixtures'
import type { WebContents } from 'electron'

describe('browser import IPC ownership', () => {
  it('only permits the primary application top frame and sanitizes all errors', async () => {
    const fixture = new BrowserImportFixtures(); fixture.enable('locked')
    const service = new BrowserLoginImport({ supported: true, discover: fixture.discover, closeBrowser: fixture.closeBrowser, read: fixture.read, verify: fixture.verify, write: async () => ({}) })
    const main = Object.assign(new EventEmitter(), { mainFrame: { url: 'app://app/' }, isDestroyed: () => false }) as unknown as WebContents
    const callbacks = new Map<string, (...args: any[]) => Promise<any>>()
    const ipc = { handle: vi.fn((channel, handler) => callbacks.set(channel, handler)), removeHandler: vi.fn() }
    const release = installBrowserImportIpc(ipc, main, service)
    const invoke = callbacks.get('stream-syncer:browser-import-invoke')!
    const event = { sender: main, senderFrame: main.mainFrame }
    expect(await invoke({ ...event, senderFrame: { url: 'app://app/' } }, 'listBrowserImportProfiles', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await invoke({ ...event, senderFrame: { url: 'app://app/' } }, 'closeImportBrowser', { requestId: 'a'.repeat(32), profileId: 'e'.repeat(32) })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await invoke(event, 'listBrowserImportProfiles', undefined)).toMatchObject({ ok: true })
    const failure = await invoke(event, 'previewBrowserLogins', { requestId: 'a'.repeat(32), profileId: 'e'.repeat(32), platforms: ['douyu'] })
    expect(failure).toMatchObject({ ok: false, code: 'browser-import-browser-in-use' })
    expect(JSON.stringify(failure)).not.toContain('synthetic-session')
    expect(await invoke(event, 'closeImportBrowser', { process: 'msedge.exe' })).toMatchObject({ ok: false, code: 'browser-import-invalid-request' })
    expect(await invoke(event, 'closeImportBrowser', { requestId: 'b'.repeat(32), profileId: 'e'.repeat(32) }))
      .toEqual({ ok: true, value: { status: 'closed', browserName: 'Microsoft Edge' } })
    fixture.enable('close-failed')
    expect(await invoke(event, 'closeImportBrowser', { requestId: 'c'.repeat(32), profileId: 'e'.repeat(32) }))
      .toMatchObject({ ok: false, code: 'browser-import-close-failed' })
    expect(await invoke(event, 'importBrowserLogins', { cookies: 'arbitrary' })).toMatchObject({ ok: false, code: 'browser-import-invalid-request' })
    expect(await invoke({ ...event, senderFrame: { url: 'app://app/' } }, 'previewManualCookies', {
      requestId: 'd'.repeat(32), platform: 'bilibili', rawText: 'DedeUserID=42; SESSDATA=secret',
    })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await invoke(event, 'previewManualCookies', {
      requestId: 'd'.repeat(32), platform: 'bilibili', rawText: 'not-valid-cookie-secret',
    })).toMatchObject({ ok: false, code: 'manual-cookie-invalid-format' })
    const manualSuccess = await invoke(event, 'previewManualCookies', {
      requestId: 'e'.repeat(32), platform: 'bilibili', rawText: 'DedeUserID=42; SESSDATA=ipc-secret-token',
    })
    expect(manualSuccess).toMatchObject({ ok: true, value: { id: 'e'.repeat(32), platform: 'bilibili', format: 'header' } })
    expect(JSON.stringify(manualSuccess)).not.toContain('ipc-secret-token')
    release(); expect(ipc.removeHandler).toHaveBeenCalledWith('stream-syncer:browser-import-invoke'); service.dispose()
  })

  it('allows both primary windows sequentially and releases when the active owning window closes', async () => {
    const fixture = new BrowserImportFixtures(); fixture.enable('accounts')
    const service = new BrowserLoginImport({ supported: true, discover: fixture.discover, closeBrowser: fixture.closeBrowser, read: fixture.read, verify: fixture.verify, write: async () => ({}) })
    const start = Object.assign(new EventEmitter(), { id: 1, mainFrame: { url: 'app://app/start' }, isDestroyed: () => false }) as unknown as WebContents
    const player = Object.assign(new EventEmitter(), { id: 2, mainFrame: { url: 'app://app/player' }, isDestroyed: () => false }) as unknown as WebContents
    const callbacks = new Map<string, (...args: any[]) => Promise<any>>()
    const ipc = { handle: vi.fn((channel, handler) => callbacks.set(channel, handler)), removeHandler: vi.fn() }
    const release = installBrowserImportIpc(ipc, () => [start, player], service)
    const invoke = callbacks.get('stream-syncer:browser-import-invoke')!
    const releaseSpy = vi.spyOn(service, 'release')

    expect(await invoke({ sender: start, senderFrame: start.mainFrame }, 'listBrowserImportProfiles', undefined)).toMatchObject({ ok: true })
    expect(await invoke({ sender: player, senderFrame: player.mainFrame }, 'listBrowserImportProfiles', undefined)).toMatchObject({ ok: true })
    expect(await invoke({ sender: start, senderFrame: start.mainFrame }, 'previewBrowserLogins', { requestId: 'a'.repeat(32), profileId: 'e'.repeat(32), platforms: ['douyu'] })).toMatchObject({ ok: true })

    // Navigating the owning window releases the import session.
    start.emit('did-start-navigation', {}, 'app://app/start', false, true)
    expect(releaseSpy).toHaveBeenCalled()
    release(); service.dispose()
  })

  it('prevents a closing window read-only call or another window cancel from disrupting an active import', async () => {
    const fixture = new BrowserImportFixtures(); fixture.enable('accounts')
    let releaseSources!: () => void
    const pendingSources = new Promise<void>(resolve => { releaseSources = resolve })
    let delayOnce = true
    const service = new BrowserLoginImport({
      supported: true,
      discover: async () => {
        if (delayOnce) { delayOnce = false; await pendingSources }
        return fixture.discover()
      },
      closeBrowser: fixture.closeBrowser,
      read: fixture.read,
      verify: fixture.verify,
      write: async () => ({}),
    })
    let startDestroyed = false
    const start = Object.assign(new EventEmitter(), { id: 1, mainFrame: { url: 'app://app/start' }, isDestroyed: () => startDestroyed }) as unknown as WebContents
    const player = Object.assign(new EventEmitter(), { id: 2, mainFrame: { url: 'app://app/player' }, isDestroyed: () => false }) as unknown as WebContents
    const callbacks = new Map<string, (...args: any[]) => Promise<any>>()
    const ipc = { handle: vi.fn((channel, handler) => callbacks.set(channel, handler)), removeHandler: vi.fn() }
    const release = installBrowserImportIpc(ipc, () => [start, player], service)
    const invoke = callbacks.get('stream-syncer:browser-import-invoke')!
    const releaseSpy = vi.spyOn(service, 'release')

    const staleList = invoke({ sender: start, senderFrame: start.mainFrame }, 'listBrowserImportProfiles', undefined)
    expect(await invoke({ sender: player, senderFrame: player.mainFrame }, 'previewBrowserLogins', { requestId: 'a'.repeat(32), profileId: 'e'.repeat(32), platforms: ['douyu'] })).toMatchObject({ ok: true })
    // Start Menu closes while its read-only profile listing settles -> must NOT release Player's preview!
    startDestroyed = true
    releaseSources()
    expect(await staleList).toMatchObject({ ok: false, code: 'forbidden' })
    expect(releaseSpy).not.toHaveBeenCalled()

    // Another window cannot cancel or clobber Player's active preview session.
    startDestroyed = false
    expect(await invoke({ sender: start, senderFrame: start.mainFrame }, 'cancelBrowserImport', { id: 'a'.repeat(32) }))
      .toMatchObject({ ok: false, code: 'browser-import-busy' })
    expect(await invoke({ sender: start, senderFrame: start.mainFrame }, 'previewBrowserLogins', { requestId: 'b'.repeat(32), profileId: 'e'.repeat(32), platforms: ['douyu'] }))
      .toMatchObject({ ok: false, code: 'browser-import-busy' })
    expect(await invoke({ sender: start, senderFrame: start.mainFrame }, 'closeImportBrowser', { bad: true }))
      .toMatchObject({ ok: false, code: 'browser-import-busy' })
    expect(releaseSpy).not.toHaveBeenCalled()

    // Once Player cancels its own preview, Start Menu can take over cleanly.
    expect(await invoke({ sender: player, senderFrame: player.mainFrame }, 'cancelBrowserImport', { id: 'a'.repeat(32) }))
      .toEqual({ ok: true, value: { cancelled: true } })
    expect(await invoke({ sender: start, senderFrame: start.mainFrame }, 'previewBrowserLogins', { requestId: 'c'.repeat(32), profileId: 'e'.repeat(32), platforms: ['douyu'] }))
      .toMatchObject({ ok: true })
    release(); service.dispose()
  })
})
