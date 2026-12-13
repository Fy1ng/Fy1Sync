/**
 * Small hooks shared by the player UI.
 *
 * Each one exists because the behaviour it wraps is easy to get subtly wrong in a
 * component body: a timer that survives a re-render, a listener attached to the document,
 * a mount point that must publish itself to a non-React owner.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { displayError, type ErrorDetails } from '../core/errorDetails'
import { useErrorState } from '../ui/ErrorDetails'
import type { SourceRole } from '../core/types'
import { apiClient } from './apiClient'
import { useSession } from './SessionContext'

/**
 * Hand a DOM container to the `MediaEngine` so it can move the role's `<video>` in.
 *
 * The ref callback rather than an effect: it runs before paint and again with `null` on
 * unmount, which is exactly the mount/unmount pair the engine needs. Returning the video
 * to nowhere on unmount keeps the element alive — the engine still owns it.
 */
export function useMediaMount(role: SourceRole): (node: HTMLDivElement | null) => void {
  const session = useSession()
  return useCallback(
    (node: HTMLDivElement | null) => {
      session.engine.mount(role, node)
    },
    [session, role],
  )
}

/**
 * Show the overlay bar on pointer entry, hide it on exit or after `idleMs` of stillness.
 *
 * The timer restarts on movement, so a still pointer over the picture goes away and a
 * moving one does not. Keyboard focus inside the bar pins it open: a control being
 * tabbed through must not vanish mid-interaction.
 */
export function useOverlayVisibility(
  idleMs = 5000,
  /** Hold the bar open regardless of pointer idleness — the player passes `paused` here. */
  keepVisible = false,
  /** Prevent auto-hiding while already visible, without force-waking a hidden bar (e.g. aligning). */
  holdWhileVisible = false,
): {
  visible: boolean
  pin: (pinned: boolean) => void
  handlers: {
    onPointerEnter: () => void
    onPointerMove: () => void
    onPointerDown: () => void
    onWheel: () => void
    onKeyDown: () => void
    onPointerLeave: () => void
  }
} {
  // Starts shown, like every other player: a first paint with no controls leaves the user
  // guessing that moving the pointer is what reveals them. The idle timer below then takes
  // it away on its own.
  const [visible, setVisible] = useState(true)
  const [pinned, setPinned] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pressed = useRef(false)
  const releasePressRef = useRef<(() => void) | null>(null)
  const keepVisibleRef = useRef(keepVisible)
  keepVisibleRef.current = keepVisible
  const holdWhileVisibleRef = useRef(holdWhileVisible)
  holdWhileVisibleRef.current = holdWhileVisible

  const clear = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const arm = useCallback(() => {
    clear()
    if (pinned || keepVisibleRef.current || holdWhileVisibleRef.current) return
    const schedule = (): void => {
      timer.current = setTimeout(() => {
        if (keepVisibleRef.current || holdWhileVisibleRef.current) {
          timer.current = null
          return
        }
        if (pressed.current) schedule()
        else {
          timer.current = null
          setVisible(false)
        }
      }, idleMs)
    }
    schedule()
  }, [clear, idleMs, pinned])

  const show = useCallback(() => {
    setVisible(true)
    arm()
  }, [arm])

  const press = useCallback(() => {
    pressed.current = true
    show()
    if (releasePressRef.current) return
    const release = (): void => {
      pressed.current = false
      releasePressRef.current = null
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', release, true)
      show()
    }
    releasePressRef.current = release
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', release, true)
  }, [show])

  useEffect(() => () => {
    clear()
    pressed.current = false
    const release = releasePressRef.current
    if (release) {
      releasePressRef.current = null
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', release, true)
    }
  }, [clear])

  // Arms the hide on mount, and again whenever `keepVisible` / `holdWhileVisible` are released,
  // so a bar held open by pause or alignment fades once normal playback resumes.
  useEffect(() => {
    if (keepVisible && holdWhileVisible) setVisible(true)
    if (keepVisible || holdWhileVisible) {
      clear()
      return
    }
    arm()
    return clear
  }, [arm, clear, keepVisible, holdWhileVisible])

  return {
    visible: visible || pinned || keepVisible,
    pin: setPinned,
    handlers: {
      onPointerEnter: show,
      onPointerMove: show,
      // A click is activity too: pressing 回退画面 five times must not let the bar fade
      // mid-adjustment just because the pointer did not travel between presses.
      onPointerDown: press,
      onWheel: show,
      onKeyDown: show,
      onPointerLeave: () => {
        if (pinned || holdWhileVisibleRef.current) return
        clear()
        setVisible(false)
      },
    },
  }
}

/**
 * Publish `source`'s height onto `host` as a CSS custom property.
 *
 * The overlay bar is the caller: its height is not a constant the stylesheet can know. It
 * folds from one row to three as the stage narrows, and the row count also depends on the
 * text inside it — 画质 reading `1080p60` is wider than 自动, which can push the right group
 * onto another line at a width where 自动 still fit. Anything that has to stay clear of the
 * bar therefore needs the height it actually has, not a number per breakpoint.
 *
 * `offsetHeight`, not `contentRect.height`: the observer entry excludes padding, and the bar
 * carries 26px of it. Rounded up, because a fractional layout height would let a subpixel of
 * the bar show through above whatever is clearing it.
 */
/**
 * Coalesce layout-reading ResizeObserver callbacks across the 240ms chat drawer slide
 * so the transition runs without per-frame forced reflows or React re-renders, then
 * runs one final measurement right when `grid-template-columns` settles.
 */
export function createChatAnimationDeferrer(
  getNode: () => HTMLElement | null,
  run: () => void,
): { runOrDefer: () => void; cancel: () => void } {
  let pendingStudio: HTMLElement | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const cleanup = (): void => {
    if (pendingStudio) {
      pendingStudio.removeEventListener('transitionend', onTransitionEnd)
      pendingStudio = null
    }
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = (): void => {
    cleanup()
    run()
  }

  const onTransitionEnd = (event: TransitionEvent): void => {
    if (event.target === pendingStudio && event.propertyName === 'grid-template-columns') {
      flush()
    }
  }

  const runOrDefer = (): void => {
    const studio = getNode()?.closest<HTMLElement>('[data-chat-animating="true"]') ?? null
    if (!studio) {
      cleanup()
      run()
      return
    }
    if (pendingStudio === studio && timer !== null) return
    cleanup()
    pendingStudio = studio
    studio.addEventListener('transitionend', onTransitionEnd)
    timer = setTimeout(flush, 320)
  }

  return { runOrDefer, cancel: cleanup }
}

export function usePublishedHeight(
  source: React.RefObject<HTMLElement | null>,
  host: React.RefObject<HTMLElement | null>,
  property: string,
): void {
  useEffect(() => {
    const node = source.current
    const target = host.current
    if (!node || !target) return
    const measure = (): void => {
      const height = node.offsetHeight
      // Zero means "not laid out yet" — jsdom always reports it, and so does a display:none
      // ancestor. Publishing it would collapse the clearance to nothing, so leave the
      // stylesheet's fallback in charge until there is a real measurement.
      if (height > 0) target.style.setProperty(property, `${Math.ceil(height)}px`)
    }
    const deferrer = createChatAnimationDeferrer(() => source.current, measure)
    measure()
    if (typeof ResizeObserver === 'undefined') return () => { deferrer.cancel(); target.style.removeProperty(property) }
    const observer = new ResizeObserver(deferrer.runOrDefer)
    observer.observe(node)
    return () => {
      deferrer.cancel()
      observer.disconnect()
      target.style.removeProperty(property)
    }
  }, [source, host, property])
}

function measureInteractiveBarHeight(node: HTMLElement | null, transparentEdge: 'top' | 'bottom', gap: number): number {
  if (!node) return 0
  const layoutHeight = node.offsetHeight || Math.ceil(node.getBoundingClientRect().height)
  if (layoutHeight <= 0) return 0
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
  const pad = Number.parseFloat(transparentEdge === 'top' ? (style?.paddingTop ?? '') : (style?.paddingBottom ?? '')) || 0
  const interactive = Math.max(0, layoutHeight - pad)
  return interactive > 0 ? Math.ceil(interactive) + gap : 0
}

/**
 * Track the interactive heights of the top and bottom overlay bars so floating windows
 * stay clear of both controls and protruding resize handles as the dock folds or prompts appear.
 */
export function useChromeInsets(
  topRef: React.RefObject<HTMLElement | null>,
  bottomRef: React.RefObject<HTMLElement | null>,
  gap = 10,
): { top: number; bottom: number } {
  const [insets, setInsets] = useState({ top: 0, bottom: 0 })

  useLayoutEffect(() => {
    const topNode = topRef.current
    const bottomNode = bottomRef.current
    if (!topNode && !bottomNode) return

    const measure = (): void => {
      const nextTop = measureInteractiveBarHeight(topRef.current, 'bottom', gap)
      const nextBottom = measureInteractiveBarHeight(bottomRef.current, 'top', gap)
      setInsets((current) =>
        current.top === nextTop && current.bottom === nextBottom ? current : { top: nextTop, bottom: nextBottom },
      )
    }

    const deferrer = createChatAnimationDeferrer(() => topRef.current ?? bottomRef.current, measure)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(deferrer.runOrDefer)
    if (observer) {
      if (topNode) observer.observe(topNode)
      if (bottomNode) observer.observe(bottomNode)
    }
    window.addEventListener('resize', deferrer.runOrDefer)
    return () => {
      deferrer.cancel()
      observer?.disconnect()
      window.removeEventListener('resize', deferrer.runOrDefer)
    }
  }, [topRef, bottomRef, gap])

  return insets
}

export type DockFold = 'none' | 'two' | 'three'

/**
 * How many rows the dock needs, from what its three groups actually hold.
 *
 * A fixed breakpoint cannot know this: 画质 reading `2160p60` on both sides, the test badge
 * on 自动对齐 or an open chat drawer each change the width the row needs. Each group is
 * measured by its children (a group's own box is its grid column, not its content), so the
 * answer does not depend on the layout it picks and cannot flip back and forth.
 *
 * - none: one row, the centre group truly centred, so both sides get the wider one's width.
 * - two: the centre on its own row, playback and the rest share the one below.
 * - three: each group on its own row.
 */
export function useDockFold(row: React.RefObject<HTMLElement | null>, gap = 16): DockFold {
  const [fold, setFold] = useState<DockFold>('none')
  useEffect(() => {
    const node = row.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const groups = Array.from(node.children) as HTMLElement[]
    const contentWidth = (group: HTMLElement): number => {
      const items = Array.from(group.children) as HTMLElement[]
      const spacing = Number.parseFloat(getComputedStyle(group).columnGap) || 0
      // scrollWidth: a child allowed to shrink (min-width: 0) reports its squeezed box, not
      // what it holds, and the squeezed box is exactly what overlaps.
      return items.reduce((sum, item) => sum + Math.max(item.offsetWidth, item.scrollWidth), 0)
        + spacing * Math.max(0, items.length - 1)
    }
    const measure = (): void => {
      const available = node.clientWidth
      if (available <= 0 || groups.length < 3) return
      const [left, center, right] = groups.map(contentWidth) as [number, number, number]
      setFold(2 * Math.max(left, right) + center + 2 * gap <= available ? 'none'
        : left + right + gap <= available ? 'two' : 'three')
    }
    const deferrer = createChatAnimationDeferrer(() => row.current, measure)
    const resize = new ResizeObserver(deferrer.runOrDefer)
    const watch = (): void => {
      resize.disconnect()
      resize.observe(node)
      for (const group of groups) for (const item of Array.from(group.children)) resize.observe(item)
    }
    // Controls come and go (画质 only with a ladder); watch the new ones as well.
    const mutations = new MutationObserver(() => { watch(); deferrer.runOrDefer() })
    for (const group of groups) mutations.observe(group, { childList: true })
    watch()
    measure()
    return () => { deferrer.cancel(); resize.disconnect(); mutations.disconnect() }
  }, [row, gap])
  return fold
}

function isValidWindowFullscreenState(value: unknown): value is { fullscreen: boolean } {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof (value as { fullscreen?: unknown }).fullscreen === 'boolean',
  )
}

/** Element-level and native window fullscreen kept in sync across HTML and OS fullscreen transitions. */
export function useFullscreen(target: React.RefObject<HTMLElement | null>): {
  active: boolean
  toggle: () => void
  error: string | null
  errorDetail: ErrorDetails | null
  clearError: () => void
} {
  const [htmlActive, setHtmlActive] = useState(false)
  const [nativeActive, setNativeActive] = useState(false)
  const [error, setError, errorDetail] = useErrorState()
  const mounted = useRef(false)
  const requestSeq = useRef(0)
  const nativeActiveRef = useRef(false)
  const windowControlsAvailableRef = useRef(false)
  const pushRevisionRef = useRef(0)
  const windowSeqRef = useRef(0)
  const lastAppliedWindowSeqRef = useRef(0)

  const setNativeFullscreen = useCallback((next: boolean): void => {
    nativeActiveRef.current = next
    setNativeActive(next)
  }, [])

  useEffect(() => {
    mounted.current = true
    let live = true
    // `Boolean`, not `!== null`: where the unprefixed Fullscreen API is missing the property
    // reads `undefined`, which is not `null`, and the page would come up believing it is
    // already fullscreen — sidebar hidden, button stuck on 退出全屏, nothing to click back.
    const updateHtml = (): void => setHtmlActive(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', updateHtml)
    updateHtml()

    const offWindowState = apiClient.subscribeWindowState((next) => {
      if (!live || !isValidWindowFullscreenState(next)) return
      pushRevisionRef.current += 1
      windowControlsAvailableRef.current = true
      setNativeFullscreen(next.fullscreen)
    })
    const reqPushRevision = pushRevisionRef.current
    const reqWindowSeq = ++windowSeqRef.current
    void apiClient.getWindowState().then((result) => {
      if (!live || pushRevisionRef.current !== reqPushRevision || reqWindowSeq < lastAppliedWindowSeqRef.current) return
      if (result.ok && isValidWindowFullscreenState(result.value)) {
        lastAppliedWindowSeqRef.current = reqWindowSeq
        windowControlsAvailableRef.current = true
        setNativeFullscreen(result.value.fullscreen)
      }
    }).catch(() => {})

    return () => {
      live = false
      mounted.current = false
      requestSeq.current += 1
      document.removeEventListener('fullscreenchange', updateHtml)
      offWindowState()
    }
  }, [setNativeFullscreen])

  const clearError = useCallback(() => {
    requestSeq.current += 1
    setError(null)
  }, [setError])

  const toggle = useCallback(() => {
    const node = target.current
    if (!node) return
    const req = ++requestSeq.current
    setError(null)
    const fail = (caught: unknown = { code: 'fullscreen-unsupported' }) => {
      if (mounted.current && requestSeq.current === req) {
        setError(displayError(caught, '无法切换全屏。请重试或使用窗口模式。'))
      }
    }
    const inHtml = Boolean(document.fullscreenElement)
    const inNative = windowControlsAvailableRef.current && nativeActiveRef.current

    if (inHtml || inNative) {
      void (async () => {
        let htmlError: unknown = null
        let hasHtmlError = false
        if (inHtml) {
          try {
            if (typeof document.exitFullscreen === 'function') await document.exitFullscreen()
            else {
              hasHtmlError = true
              htmlError = { code: 'fullscreen-unsupported' }
            }
          } catch (caught) {
            hasHtmlError = true
            htmlError = caught
          }
        }
        if (!mounted.current || requestSeq.current !== req) return

        const stillNative = windowControlsAvailableRef.current && nativeActiveRef.current
        if (inNative || stillNative) {
          const reqPushRevision = pushRevisionRef.current
          const reqWindowSeq = ++windowSeqRef.current
          try {
            const result = await apiClient.windowControl('exit-fullscreen')
            if (!mounted.current) return
            if (result.ok && isValidWindowFullscreenState(result.value)) {
              if (pushRevisionRef.current === reqPushRevision && reqWindowSeq >= lastAppliedWindowSeqRef.current) {
                lastAppliedWindowSeqRef.current = reqWindowSeq
                windowControlsAvailableRef.current = true
                setNativeFullscreen(result.value.fullscreen)
              }
              if (hasHtmlError && document.fullscreenElement) fail(htmlError)
            } else if (hasHtmlError && document.fullscreenElement) {
              fail(htmlError)
            } else if (nativeActiveRef.current) {
              fail(result)
            }
          } catch (caught) {
            if (!mounted.current) return
            if (hasHtmlError && document.fullscreenElement) {
              fail(htmlError)
            } else if (nativeActiveRef.current) {
              fail(caught)
            }
          }
          return
        }

        if (hasHtmlError) fail(htmlError)
      })()
      return
    }

    try {
      if (node.requestFullscreen) void node.requestFullscreen().catch(fail)
      else fail()
    } catch (caught) { fail(caught) }
  }, [target, setError, setNativeFullscreen])

  return { active: htmlActive || nativeActive, toggle, error: error || null, errorDetail, clearError }
}

/**
 * A requestAnimationFrame loop that keeps a stable callback identity.
 *
 * When `minIntervalMs` (or a dynamic getter) is > 0, spaces consecutive VSync callbacks through
 * a bounded timer so 360Hz/540Hz/720Hz displays do not spin JS work on every refresh while
 * keeping DOM mutations VSync-aligned and compositor animations at native display Hz.
 */
export function useAnimationFrame(
  callback: (nowMs: number) => void,
  active = true,
  minIntervalMs: number | (() => number) = 0,
): void {
  const latest = useRef(callback)
  latest.current = callback
  const latestInterval = useRef(minIntervalMs)
  latestInterval.current = minIntervalMs

  useEffect(() => {
    if (!active || typeof requestAnimationFrame === 'undefined') return
    let stopped = false
    let frame = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const scheduleNext = (): void => {
      if (stopped) return
      const raw = typeof latestInterval.current === 'function' ? latestInterval.current() : latestInterval.current
      const delay = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0
      if (delay <= 0) {
        frame = requestAnimationFrame(tick)
        return
      }
      timer = setTimeout(() => {
        timer = null
        if (!stopped && !frame) frame = requestAnimationFrame(tick)
      }, delay)
    }
    function tick(now: number): void {
      frame = 0
      if (stopped) return
      latest.current(now)
      scheduleNext()
    }
    frame = requestAnimationFrame(tick)
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [active])
}
