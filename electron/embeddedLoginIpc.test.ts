import { describe, expect, it, vi } from 'vitest'
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import { installEmbeddedLoginIpc } from './embeddedLoginIpc'

describe('login-card IPC ownership', () => {
  it('rejects remote frames and other app windows, then checks exact argument shapes', async () => {
    let handler!: (event: IpcMainInvokeEvent, method: unknown, args: unknown) => Promise<unknown>
    const ipc = { handle: vi.fn((_channel, value) => { handler = value }), removeHandler: vi.fn() }
    const owner = { mainFrame: { url: 'app://app/' }, isDestroyed: () => false, send: vi.fn() }
    const controller = { state: vi.fn(() => null), subscribe: vi.fn(() => vi.fn()), setViewport: vi.fn(), cancel: vi.fn(async () => {}), retry: vi.fn(async () => {}), back: vi.fn(async () => {}) }
    const release = installEmbeddedLoginIpc(ipc as unknown as IpcMain, owner as unknown as WebContents, controller)
    const event = { sender: owner, senderFrame: owner.mainFrame } as unknown as IpcMainInvokeEvent
    expect(await handler({ ...event, senderFrame: { url: 'https://passport.bilibili.com/login' } } as IpcMainInvokeEvent, 'getEmbeddedLogin', undefined))
      .toMatchObject({ ok: false, code: 'forbidden' })
    expect(await handler({ ...event, sender: { ...owner } } as unknown as IpcMainInvokeEvent, 'getEmbeddedLogin', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await handler(event, 'getEmbeddedLogin', {})).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(await handler(event, 'getEmbeddedLogin', undefined)).toEqual({ ok: true, value: null })
    expect(await handler(event, 'setEmbeddedLoginViewport', { url: 'https://evil.test' })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    const id = 'bba6003a-b1d2-4fe4-a712-5dd84a358c1f'
    expect(await handler(event, 'cancelEmbeddedLogin', { id })).toEqual({ ok: true, value: { ok: true } })
    expect(controller.cancel).toHaveBeenCalledWith(id)
    release()
    expect(await handler(event, 'getEmbeddedLogin', undefined)).toMatchObject({ ok: false, code: 'forbidden' })
  })

  it('scopes active login state and control strictly to the owning primary window in dual-window mode', async () => {
    let handler!: (event: IpcMainInvokeEvent, method: unknown, args: unknown) => Promise<unknown>
    let notify!: (state: unknown) => void
    const ipc = { handle: vi.fn((_channel, value) => { handler = value }), removeHandler: vi.fn() }
    const start = { id: 1, mainFrame: { url: 'app://app/start' }, isDestroyed: () => false, send: vi.fn() }
    const player = { id: 2, mainFrame: { url: 'app://app/player' }, isDestroyed: () => false, send: vi.fn() }
    const activeState = { id: 'bba6003a-b1d2-4fe4-a712-5dd84a358c1f', platform: 'bilibili' as const, purpose: 'login' as const, phase: 'ready' as const }
    let currentOwnerId: number | null = 1
    let currentState: typeof activeState | null = activeState
    const controller = {
      state: vi.fn(() => currentState),
      ownerWebContentsId: vi.fn(() => currentOwnerId),
      subscribe: vi.fn((listener: (state: unknown) => void) => { notify = listener; return vi.fn() }),
      setViewport: vi.fn(),
      cancel: vi.fn(async () => {}),
      retry: vi.fn(async () => {}),
      back: vi.fn(async () => {}),
    }
    const release = installEmbeddedLoginIpc(
      ipc as unknown as IpcMain,
      () => [start as unknown as WebContents, player as unknown as WebContents],
      controller,
    )
    notify(activeState)
    expect(start.send).toHaveBeenCalledWith('stream-syncer:embedded-login', activeState)
    expect(player.send).not.toHaveBeenCalled()

    const startEvent = { sender: start, senderFrame: start.mainFrame } as unknown as IpcMainInvokeEvent
    const playerEvent = { sender: player, senderFrame: player.mainFrame } as unknown as IpcMainInvokeEvent
    expect(await handler(startEvent, 'getEmbeddedLogin', undefined)).toEqual({ ok: true, value: activeState })
    expect(await handler(playerEvent, 'getEmbeddedLogin', undefined)).toEqual({ ok: true, value: null })
    expect(await handler(playerEvent, 'cancelEmbeddedLogin', { id: activeState.id })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await handler(startEvent, 'cancelEmbeddedLogin', { id: activeState.id })).toEqual({ ok: true, value: { ok: true } })

    currentState = null
    currentOwnerId = null
    notify(null)
    expect(start.send).toHaveBeenLastCalledWith('stream-syncer:embedded-login', null)
    release()
  })
})
