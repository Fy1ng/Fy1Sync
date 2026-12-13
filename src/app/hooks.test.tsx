/**
 * Tests for `usePublishedHeight`.
 *
 * It is the one hook here whose contract is a side effect on an element nobody looks at
 * directly: a CSS custom property that other rules read. The bar's height is not a number the
 * stylesheet can know — it folds with the stage width and with the length of its own labels —
 * so the interesting cases are the ones where there is nothing worth publishing yet, and
 * `offsetHeight` is 0 in jsdom for everything, which is exactly that case.
 */

import { useRef } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WindowState } from '../../electron/contracts'
import { apiClient } from './apiClient'

import { useChromeInsets, useFullscreen, usePublishedHeight } from './hooks'

/**
 * jsdom lays nothing out, so `offsetHeight` is 0 everywhere. Defining it per element is how a
 * test gets to say "this one is 103px tall" without a layout engine.
 */
function setHeight(node: HTMLElement, height: number): void {
  Object.defineProperty(node, 'offsetHeight', { configurable: true, value: height })
}

/** Host with the property, source whose height goes into it — the stage/bar pair, minimally. */
function Harness({ height }: { height: number }): React.ReactNode {
  const host = useRef<HTMLDivElement | null>(null)
  const source = useRef<HTMLDivElement | null>(null)
  usePublishedHeight(source, host, '--bar-clearance')
  return (
    <div data-testid="host" ref={host}>
      <div
        data-testid="source"
        ref={(node) => {
          // Has to populate `source` as well as fake the height — a callback ref *is* the ref,
          // so assigning it here is what the hook reads. Runs during commit, before effects.
          source.current = node
          if (node) setHeight(node, height)
        }}
      />
    </div>
  )
}

describe('usePublishedHeight', () => {
  it('publishes the source height onto the host', () => {
    const { getByTestId } = render(<Harness height={103} />)
    expect(getByTestId('host').style.getPropertyValue('--bar-clearance')).toBe('103px')
  })

  it('rounds a fractional height up', () => {
    // Down would leave a subpixel of the bar showing above whatever is clearing it.
    const { getByTestId } = render(<Harness height={66.4} />)
    expect(getByTestId('host').style.getPropertyValue('--bar-clearance')).toBe('67px')
  })

  it('publishes nothing while the source has no laid-out height', () => {
    // 0 means "not measured yet", not "needs no clearance". Publishing it would collapse the
    // clearance to nothing and put the preview thumbnail back under the bar; leaving the
    // property unset keeps the stylesheet's own fallback in charge.
    const { getByTestId } = render(<Harness height={0} />)
    expect(getByTestId('host').style.getPropertyValue('--bar-clearance')).toBe('')
  })

  it('removes the property on unmount', () => {
    const { getByTestId, unmount } = render(<Harness height={142} />)
    const host = getByTestId('host')
    expect(host.style.getPropertyValue('--bar-clearance')).toBe('142px')
    unmount()
    expect(host.style.getPropertyValue('--bar-clearance')).toBe('')
  })
})

function ChromeInsetsHarness({
  topHeight,
  topPaddingBottom = 0,
  bottomHeight,
  bottomPaddingTop = 0,
}: {
  topHeight: number
  topPaddingBottom?: number
  bottomHeight: number
  bottomPaddingTop?: number
}): React.ReactNode {
  const top = useRef<HTMLDivElement | null>(null)
  const bottom = useRef<HTMLDivElement | null>(null)
  const insets = useChromeInsets(top, bottom, 10)
  return (
    <div>
      <div
        data-testid="top"
        style={topPaddingBottom ? { paddingBottom: `${topPaddingBottom}px` } : undefined}
        ref={(node) => {
          top.current = node
          if (node) setHeight(node, topHeight)
        }}
      />
      <div
        data-testid="bottom"
        style={bottomPaddingTop ? { paddingTop: `${bottomPaddingTop}px` } : undefined}
        ref={(node) => {
          bottom.current = node
          if (node) setHeight(node, bottomHeight)
        }}
      />
      <output data-testid="insets">{`${insets.top},${insets.bottom}`}</output>
    </div>
  )
}

describe('useChromeInsets', () => {
  it('subtracts transparent gradient padding and adds clearance gap', () => {
    const { getByTestId } = render(
      <ChromeInsetsHarness topHeight={78} topPaddingBottom={28} bottomHeight={136} bottomPaddingTop={40} />,
    )
    expect(getByTestId('insets')).toHaveTextContent('60,106')
  })

  it('reports zero insets while bars have no laid-out height', () => {
    const { getByTestId } = render(<ChromeInsetsHarness topHeight={0} bottomHeight={0} />)
    expect(getByTestId('insets')).toHaveTextContent('0,0')
  })

  it('updates when ResizeObserver reports a taller folded dock', () => {
    const callbacks: ResizeObserverCallback[] = []
    const Original = window.ResizeObserver
    window.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb) }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver

    try {
      const { getByTestId } = render(
        <ChromeInsetsHarness topHeight={78} topPaddingBottom={28} bottomHeight={136} bottomPaddingTop={40} />,
      )
      expect(getByTestId('insets')).toHaveTextContent('60,106')
      setHeight(getByTestId('bottom'), 198)
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver)
      })
      expect(getByTestId('insets')).toHaveTextContent('60,168')
    } finally {
      window.ResizeObserver = Original
    }
  })
})

function FullscreenHarness() {
  const target = useRef<HTMLDivElement | null>(null)
  const fullscreen = useFullscreen(target)
  return <div ref={target} data-active={fullscreen.active ? 'true' : 'false'}>
    <button type="button" onClick={fullscreen.toggle}>{fullscreen.active ? '退出全屏' : '切换'}</button>
    <button type="button" onClick={fullscreen.clearError}>清除</button>
    {fullscreen.error && <p role="alert">{fullscreen.error}</p>}
  </div>
}

describe('fullscreen errors', () => {
  it('shows a rejected permission and clears the message on retry', async () => {
    const request = vi.spyOn(Element.prototype, 'requestFullscreen').mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined)
    render(<FullscreenHarness />)
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法切换全屏')
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('shows synchronous fullscreen failures without throwing from the click handler', () => {
    vi.spyOn(Element.prototype, 'requestFullscreen').mockImplementation(() => { throw new Error('unavailable') })
    render(<FullscreenHarness />)
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    expect(screen.getByRole('alert')).toHaveTextContent('无法切换全屏')
  })

  it('clears fullscreen errors explicitly and ignores stale rejected requests', async () => {
    let rejectFirst!: (reason?: unknown) => void
    const firstPromise = new Promise<void>((_, reject) => { rejectFirst = reject })
    vi.spyOn(Element.prototype, 'requestFullscreen').mockReturnValueOnce(firstPromise)
    render(<FullscreenHarness />)
    fireEvent.click(screen.getByRole('button', { name: '切换' }))
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    await act(async () => {
      rejectFirst(new Error('late failure'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('unified HTML and native window fullscreen', () => {
  const originalFullscreenElement = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalFullscreenElement) Object.defineProperty(document, 'fullscreenElement', originalFullscreenElement)
    else Reflect.deleteProperty(document, 'fullscreenElement')
  })

  it('tracks native fullscreen state and exits via windowControl without stacking HTML fullscreen', async () => {
    let pushState: ((state: WindowState) => void) | null = null
    vi.spyOn(apiClient, 'subscribeWindowState').mockImplementation((listener) => {
      pushState = listener
      return () => { pushState = null }
    })
    vi.spyOn(apiClient, 'getWindowState').mockResolvedValue({
      ok: true, value: { maximized: false, fullscreen: false, focused: true },
    })
    const control = vi.spyOn(apiClient, 'windowControl').mockResolvedValue({
      ok: true, value: { maximized: false, fullscreen: false, focused: true },
    })
    const request = vi.spyOn(Element.prototype, 'requestFullscreen').mockResolvedValue(undefined)

    const { container } = render(<FullscreenHarness />)
    await waitFor(() => expect(apiClient.getWindowState).toHaveBeenCalledOnce())
    expect(container.firstElementChild).toHaveAttribute('data-active', 'false')

    act(() => {
      pushState?.({ maximized: false, fullscreen: true, focused: true })
    })
    expect(container.firstElementChild).toHaveAttribute('data-active', 'true')
    expect(screen.getByRole('button', { name: '退出全屏' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(control).toHaveBeenCalledExactlyOnceWith('exit-fullscreen'))
    expect(request).not.toHaveBeenCalled()
    expect(container.firstElementChild).toHaveAttribute('data-active', 'false')
  })

  it('exits HTML fullscreen first and then native fullscreen when both are active', async () => {
    const callOrder: string[] = []
    let activeFsEl: Element | null = null
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => activeFsEl })

    vi.spyOn(apiClient, 'subscribeWindowState').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'getWindowState').mockResolvedValue({
      ok: true, value: { maximized: false, fullscreen: true, focused: true },
    })
    vi.spyOn(apiClient, 'windowControl').mockImplementation(async (action) => {
      callOrder.push(`ipc:${action}`)
      return { ok: true, value: { maximized: false, fullscreen: false, focused: true } }
    })
    vi.spyOn(document, 'exitFullscreen').mockImplementation(async () => {
      callOrder.push('html:exit')
      activeFsEl = null
      document.dispatchEvent(new Event('fullscreenchange'))
    })

    const { container } = render(<FullscreenHarness />)
    await waitFor(() => expect(container.firstElementChild).toHaveAttribute('data-active', 'true'))
    activeFsEl = container.firstElementChild
    act(() => { document.dispatchEvent(new Event('fullscreenchange')) })

    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(callOrder).toEqual(['html:exit', 'ipc:exit-fullscreen']))
    expect(container.firstElementChild).toHaveAttribute('data-active', 'false')
  })

  it('ignores stale getWindowState and exit-fullscreen responses arriving after a newer push and surfaces native exit errors', async () => {
    let pushState: ((state: WindowState) => void) | null = null
    let resolveInitial!: (value: { ok: true; value: WindowState }) => void
    let resolveExit!: (value: { ok: true; value: WindowState }) => void

    vi.spyOn(apiClient, 'subscribeWindowState').mockImplementation((listener) => {
      pushState = listener
      return () => { pushState = null }
    })
    vi.spyOn(apiClient, 'getWindowState').mockImplementation(() => new Promise(resolve => { resolveInitial = resolve }))
    const control = vi.spyOn(apiClient, 'windowControl')
      .mockImplementationOnce(() => new Promise(resolve => { resolveExit = resolve }))
      .mockResolvedValueOnce({ ok: false, code: 'not-available', message: '窗口不可用' })

    const { container } = render(<FullscreenHarness />)
    act(() => { pushState?.({ maximized: false, fullscreen: true, focused: true }) })
    expect(container.firstElementChild).toHaveAttribute('data-active', 'true')

    // Late initial getWindowState saying fullscreen: false must not clobber newer push fullscreen: true.
    await act(async () => {
      resolveInitial({ ok: true, value: { maximized: false, fullscreen: false, focused: true } })
      await Promise.resolve()
    })
    expect(container.firstElementChild).toHaveAttribute('data-active', 'true')

    // Late exit-fullscreen response saying fullscreen: true (e.g. macOS async animation) must not revert newer push fullscreen: false.
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(control).toHaveBeenCalledTimes(1))
    act(() => { pushState?.({ maximized: false, fullscreen: false, focused: true }) })
    expect(container.firstElementChild).toHaveAttribute('data-active', 'false')
    await act(async () => {
      resolveExit({ ok: true, value: { maximized: false, fullscreen: true, focused: true } })
      await Promise.resolve()
    })
    expect(container.firstElementChild).toHaveAttribute('data-active', 'false')

    // Failed native exit reports an error alert when window is still natively fullscreen.
    act(() => { pushState?.({ maximized: false, fullscreen: true, focused: true }) })
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法切换全屏')

    // Late failed exit-fullscreen response after a newer fullscreen:false push must not show a false error.
    let resolveLateFail!: (value: { ok: false; code: string; message: string }) => void
    control.mockImplementationOnce(() => new Promise(resolve => { resolveLateFail = resolve }))
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    await waitFor(() => expect(control).toHaveBeenCalledTimes(3))
    act(() => { pushState?.({ maximized: false, fullscreen: false, focused: true }) })
    await act(async () => {
      resolveLateFail({ ok: false, code: 'not-available', message: '窗口不可用' })
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not invoke native exit-fullscreen after unmounting while HTML exitFullscreen is pending', async () => {
    let finishHtmlExit!: () => void
    let activeFsEl: Element | null = null
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => activeFsEl })

    vi.spyOn(apiClient, 'subscribeWindowState').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'getWindowState').mockResolvedValue({
      ok: true, value: { maximized: false, fullscreen: true, focused: true },
    })
    const control = vi.spyOn(apiClient, 'windowControl').mockResolvedValue({
      ok: true, value: { maximized: false, fullscreen: false, focused: true },
    })
    vi.spyOn(document, 'exitFullscreen').mockImplementation(() => new Promise<void>(resolve => { finishHtmlExit = resolve }))

    const { container, unmount } = render(<FullscreenHarness />)
    await waitFor(() => expect(container.firstElementChild).toHaveAttribute('data-active', 'true'))
    activeFsEl = container.firstElementChild
    act(() => { document.dispatchEvent(new Event('fullscreenchange')) })

    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    unmount()
    await act(async () => {
      finishHtmlExit()
      await Promise.resolve()
    })
    expect(control).not.toHaveBeenCalled()
  })
})
