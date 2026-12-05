import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { installExternalNavigation } from './externalNavigation'

function fixture(document = 'app://app/') {
  const events = new EventEmitter()
  let popup: (details: { url: string }) => { action: string }
  const contents = Object.assign(events, { getURL: () => document, setWindowOpenHandler: (handler: typeof popup) => { popup = handler } }) as unknown as WebContents
  const open = vi.fn(async (_url: string) => {})
  const failure = vi.fn()
  installExternalNavigation(contents, open, undefined, failure)
  return { events, open, failure, popup: (url: string) => popup!({ url }) }
}

describe('external web navigation without app privileges', () => {
  it('opens ordinary links, redirects and new windows in the browser while preserving the app document', async () => {
    const f = fixture()
    for (const event of ['will-navigate', 'will-redirect']) {
      const preventDefault = vi.fn()
      f.events.emit(event, { preventDefault }, 'https://arbitrary.invalid:8443/path')
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    expect(f.popup('http://127.0.0.1:9210/')).toEqual({ action: 'deny' })
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(3))
    expect(f.open).toHaveBeenCalledWith('https://arbitrary.invalid:8443/path')
    expect(f.open).toHaveBeenCalledWith('http://127.0.0.1:9210/')
  })

  it('keeps internal navigation and does not launch executable schemes or grant a remote document browser access', async () => {
    const f = fixture(), preventDefault = vi.fn()
    f.events.emit('will-navigate', { preventDefault }, 'app://app/pip')
    expect(preventDefault).not.toHaveBeenCalled()
    f.events.emit('will-navigate', { preventDefault }, 'app://app/admin')
    expect(preventDefault).toHaveBeenCalledOnce()
    for (const url of ['file:///private', 'javascript:alert(1)', 'powershell:command', 'invalid']) f.popup(url)
    const remote = fixture('https://remote.invalid/')
    remote.popup('https://other.invalid/')
    await Promise.resolve(); await Promise.resolve()
    expect(f.open).not.toHaveBeenCalled()
    expect(remote.open).not.toHaveBeenCalled()
  })

  it('reports an actual browser launch failure without exposing the target or credentials', async () => {
    const f = fixture()
    f.open.mockRejectedValueOnce(new Error('synthetic failure'))
    f.popup('https://example.invalid/')
    await vi.waitFor(() => expect(f.failure).toHaveBeenCalledOnce())
    expect(f.failure).toHaveBeenCalledWith()
  })

  it('delegates controlled popups to allowWindowOpen without falling back to external browser launch on allow or explicit deny', async () => {
    const events = new EventEmitter()
    let popup!: (details: { url: string; frameName?: string }) => { action: string }
    const contents = Object.assign(events, {
      getURL: () => 'app://app/player',
      setWindowOpenHandler: (handler: typeof popup) => { popup = handler },
    }) as unknown as WebContents
    const open = vi.fn(async (_url: string) => {})
    const allowWindowOpen = vi.fn((details: { url: string; frameName?: string }) => {
      if (details.url === 'app://app/secondary-preview' && details.frameName === 'fy1sync-secondary-preview') {
        return { action: 'allow' as const }
      }
      if (details.frameName === 'fy1sync-secondary-preview') {
        return { action: 'deny' as const }
      }
      return null
    })
    installExternalNavigation(contents, open, undefined, undefined, allowWindowOpen as never)

    expect(popup({ url: 'app://app/secondary-preview', frameName: 'fy1sync-secondary-preview' })).toEqual({ action: 'allow' })
    expect(popup({ url: 'https://blocked.invalid/', frameName: 'fy1sync-secondary-preview' })).toEqual({ action: 'deny' })
    expect(popup({ url: 'https://external.invalid/', frameName: '_blank' })).toEqual({ action: 'deny' })

    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    expect(open).toHaveBeenCalledWith('https://external.invalid/')
  })
})
