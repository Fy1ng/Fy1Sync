import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatPopoutWindowState, StreamSyncerBridge } from '../../electron/contracts'
import type { FeatureEvent } from '../../electron/featureContracts'
import {
  CHAT_POPOUT_FRAME,
  CHAT_POPOUT_PATH,
  CHAT_POPOUT_READY_EVENT,
  CHAT_POPOUT_ROOT_ID,
  useChatPopout,
} from './ChatPopout'

function createChildWindowFixture(pathname = CHAT_POPOUT_PATH) {
  const childDoc = document.implementation.createHTMLDocument('chat-popout')
  const bootstrapRoot = childDoc.createElement('div')
  bootstrapRoot.id = 'root'
  childDoc.body.appendChild(bootstrapRoot)

  const listeners = new Map<string, Set<EventListener>>()
  let closed = false

  const childWin = {
    document: childDoc,
    location: { pathname },
    get closed() { return closed },
    focus: vi.fn(),
    close: vi.fn(() => { closed = true }),
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn)
    }),
    dispatchEvent: (event: Event) => {
      for (const fn of listeners.get(event.type) ?? []) fn(event)
      return true
    },
    emitExternalClose: () => {
      closed = true
      for (const fn of listeners.get('beforeunload') ?? []) fn(new Event('beforeunload'))
    },
  }
  return { childWin: childWin as unknown as Window & { emitExternalClose: () => void }, childDoc }
}

function TestHost({
  roomName = '玩机器Machine',
  onDockBack,
}: {
  roomName?: string | null
  onDockBack: () => void
}) {
  const popout = useChatPopout({ roomName, onDockBack })
  return (
    <div>
      <button type="button" onClick={() => popout.openPopout()}>弹出弹幕</button>
      <button type="button" onClick={() => popout.closePopout()}>收回弹幕</button>
      <button type="button" onClick={() => popout.focusPopout()}>聚焦弹幕</button>
      <span data-testid="popout-open">{String(popout.open)}</span>
      {!popout.open && <div data-testid="docked-drawer">停靠弹幕</div>}
      {popout.attached && popout.renderPortal(<div data-testid="popped-drawer">悬浮弹幕内容</div>)}
    </div>
  )
}

describe('useChatPopout & ChatPopoutShell', () => {
  let listeners: Array<(event: FeatureEvent) => void>
  let invoke: ReturnType<typeof vi.fn>
  let state: ChatPopoutWindowState

  beforeEach(() => {
    listeners = []
    state = { maximized: false, fullscreen: false, focused: true, alwaysOnTop: false }
    invoke = vi.fn(async (method: string, args: unknown) => {
      if (method === 'getWindowState') return { ok: true, value: { maximized: false, fullscreen: false, focused: true } }
      if (method === 'getChatPopoutWindowState') return { ok: true, value: state }
      if (method === 'controlChatPopoutWindow') {
        const action = (args as { action: string }).action
        if (action === 'toggle-always-on-top') {
          state = { ...state, alwaysOnTop: !state.alwaysOnTop }
          for (const listener of listeners) listener({ topic: 'chat-popout-window-state', data: state })
        }
        return { ok: true, value: state }
      }
      return { ok: false, code: 'unexpected', message: method }
    })
    vi.stubGlobal('streamSyncer', {
      invoke: invoke as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: (listener: (event: FeatureEvent) => void) => {
        listeners.push(listener)
        return () => { listeners = listeners.filter((l) => l !== listener) }
      },
    } satisfies StreamSyncerBridge)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('opens a controlled popout portal, mirrors parent stylesheets, toggles alwaysOnTop, and docks back cleanly', async () => {
    const parentStyle = document.createElement('style')
    parentStyle.textContent = '.chat-test-token { color: red; }'
    document.head.appendChild(parentStyle)

    const { childWin, childDoc } = createChildWindowFixture()
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(childWin)
    const onDockBack = vi.fn()

    try {
      render(<TestHost onDockBack={onDockBack} />)
      expect(screen.getByTestId('docked-drawer')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '弹出弹幕' }))
      expect(openSpy).toHaveBeenCalledWith(
        CHAT_POPOUT_PATH,
        CHAT_POPOUT_FRAME,
        expect.stringContaining('width=360'),
      )

      // Strictly single-instance: docked drawer gone, portal mounted inside child document.
      expect(screen.queryByTestId('docked-drawer')).toBeNull()
      const mount = childDoc.getElementById(CHAT_POPOUT_ROOT_ID)!
      expect(mount).not.toBeNull()
      expect(mount.textContent).toContain('悬浮弹幕内容')
      expect(childDoc.head.textContent).toContain('.chat-test-token')

      // Default minimize / maximize / close caption buttons are omitted; pin is icon-only and "收回" is top-right.
      expect(childDoc.querySelector('button[title="最小化"]')).toBeNull()
      expect(childDoc.querySelector('button[title="最大化"]')).toBeNull()
      expect(childDoc.querySelector('button[title="关闭并收回"]')).toBeNull()

      // Pin (always-on-top) button is icon-only, enables once window state loads, toggles via IPC, and updates aria-pressed.
      const pinBtn = childDoc.querySelector('button[title="窗口置顶"]') as HTMLButtonElement
      expect(pinBtn).not.toBeNull()
      expect(pinBtn.textContent?.trim()).toBe('')
      expect(pinBtn.getAttribute('aria-label')).toBe('窗口置顶')
      await waitFor(() => expect(pinBtn.disabled).toBe(false))
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false')
      act(() => { pinBtn.click() })
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('controlChatPopoutWindow', { action: 'toggle-always-on-top' }))
      await waitFor(() => expect(childDoc.querySelector('button[title="取消窗口置顶"]')?.getAttribute('aria-pressed')).toBe('true'))

      // Clicking "收回" at the far top-right closes child window and invokes onDockBack.
      const toolButtons = [...childDoc.querySelectorAll('.chat-popout-tools button')]
      const dockBtn = childDoc.querySelector('button[title="收回至主窗口右侧抽屉"]') as HTMLButtonElement
      expect(dockBtn).not.toBeNull()
      expect(toolButtons.at(-1)).toBe(dockBtn)
      act(() => { dockBtn.click() })
      expect(childWin.close).toHaveBeenCalledOnce()
      expect(onDockBack).toHaveBeenCalledOnce()
      expect(screen.getByTestId('docked-drawer')).toBeInTheDocument()
    } finally {
      parentStyle.remove()
    }
  })

  it('waits for /chat-popout commit on async window load and docks back when child closes externally', async () => {
    const { childWin, childDoc } = createChildWindowFixture('about:blank')
    vi.spyOn(window, 'open').mockReturnValue(childWin)
    const onDockBack = vi.fn()

    render(<TestHost onDockBack={onDockBack} />)
    fireEvent.click(screen.getByRole('button', { name: '弹出弹幕' }))
    expect(screen.getByTestId('popout-open')).toHaveTextContent('true')

    // Simulate child navigation committing to /chat-popout and firing ready event.
    act(() => {
      Object.defineProperty(childWin, 'location', { value: { pathname: CHAT_POPOUT_PATH }, configurable: true })
      const committedDoc = document.implementation.createHTMLDocument('committed')
      committedDoc.body.appendChild(committedDoc.createElement('div'))
      Object.defineProperty(childWin, 'document', { value: committedDoc, configurable: true })
      window.dispatchEvent(new Event(CHAT_POPOUT_READY_EVENT))
    })
    expect(childWin.document.getElementById(CHAT_POPOUT_ROOT_ID)?.textContent).toContain('悬浮弹幕内容')
    expect(childDoc.getElementById(CHAT_POPOUT_ROOT_ID)).toBeNull()

    // External OS close triggers dock-back callback.
    act(() => { childWin.emitExternalClose() })
    expect(onDockBack).toHaveBeenCalledOnce()
    expect(screen.getByTestId('popout-open')).toHaveTextContent('false')
  })

  it('closes child window silently without calling onDockBack when parent Studio unmounts', () => {
    const { childWin } = createChildWindowFixture()
    vi.spyOn(window, 'open').mockReturnValue(childWin)
    const onDockBack = vi.fn()

    const { unmount } = render(<TestHost onDockBack={onDockBack} />)
    fireEvent.click(screen.getByRole('button', { name: '弹出弹幕' }))
    unmount()
    expect(childWin.close).toHaveBeenCalledOnce()
    expect(onDockBack).not.toHaveBeenCalled()
  })
})
