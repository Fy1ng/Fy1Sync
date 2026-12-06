import { StrictMode, useRef, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CameraStore, DEFAULT_CAMERA_WINDOW, type CameraConfig } from '../app/camera'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { setCameraStoreForTests, useCamera } from '../app/useCamera'
import { primeMediaElement } from '../test/setup'
import { CameraOverlay } from '../ui/CameraOverlay'
import { Favorites } from './favorites/Favorites'
import { Intake } from './Intake'
import { resetSavedRooms } from './savedRooms'
import type { FeatureEvent, SavedRoom } from '../../electron/featureContracts'
import { Sheet, Segmented, SideTabs } from './kit'
import { NotificationRack, type PersistentNotice } from './NotificationCenter'
import { PreviewPip } from './PreviewPip'
import { SourceChip } from './SourceChip'
import { SourceLoaderProvider } from './sources'
import { SyncCapsule } from './sync'
import { DanmakuSwitch } from './transport'

interface FakeAnimation {
  el: Element
  keyframes: Keyframe[] | PropertyIndexedKeyframes | null
  options: number | KeyframeAnimationOptions | undefined
  cancelled: boolean
  finished: boolean
  cancel: ReturnType<typeof vi.fn>
  finish: () => void
  onfinish: ((ev: AnimationPlaybackEvent) => void) | null
  oncancel: ((ev: AnimationPlaybackEvent) => void) | null
}

let createdAnimations: FakeAnimation[] = []
let reducedMotion = false
const sessions: Session[] = []

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function installAnimationMock(): void {
  createdAnimations = []
  const animateMock = function (
    this: Element,
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    const anim: FakeAnimation = {
      el: this,
      keyframes,
      options,
      cancelled: false,
      finished: false,
      onfinish: null,
      oncancel: null,
      cancel: vi.fn(() => {
        if (anim.cancelled || anim.finished) return
        anim.cancelled = true
        anim.oncancel?.({} as AnimationPlaybackEvent)
      }),
      finish: () => {
        if (anim.cancelled || anim.finished) return
        anim.finished = true
        anim.onfinish?.({} as AnimationPlaybackEvent)
      },
    }
    createdAnimations.push(anim)
    return anim as unknown as Animation
  }
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: animateMock,
  })
}

function mockRect(node: Element, rect: { left: number; top: number; width: number; height: number }): void {
  vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  } as DOMRect)
}

beforeEach(() => {
  reducedMotion = false
  localStorage.clear()
  installAnimationMock()
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })))
})

afterEach(() => {
  cleanup()
  document.querySelectorAll('.sheet-exit-ghost, .notice-ghost-layer, .floating-exit-ghost').forEach(node => node.remove())
  Reflect.deleteProperty(Element.prototype, 'animate')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
  Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  setCameraStoreForTests(null)
  resetSavedRooms()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('UI motion & drag/ghost safety invariants', () => {
  it('cancels PreviewPip enter WAAPI synchronously before measuring start geometry on pointerdown (H1)', () => {
    const session = makeSession()
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 1000 } })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 600 } })

    function Harness() {
      const stageRef = useRef<HTMLDivElement | null>(null)
      return (
        <div className="studio">
          <div className="streams-primary" ref={stageRef}>
            <PreviewPip role="commentary" mountRef={() => {}} stageRef={stageRef} onSwap={() => {}} onHide={() => {}} />
          </div>
        </div>
      )
    }

    const { container } = render(<SessionProvider session={session}><Harness /></SessionProvider>)
    const pip = container.querySelector<HTMLElement>('.pip')!
    const enterAnim = createdAnimations.find(a => a.el === pip)!
    expect(enterAnim).toBeDefined()
    expect(enterAnim.cancelled).toBe(false)

    // Verify enterAnim.cancel() has ALREADY run by the time getBoundingClientRect() is read on pointerdown.
    let cancelledBeforeMeasure = false
    vi.spyOn(pip, 'getBoundingClientRect').mockImplementation(() => {
      cancelledBeforeMeasure = enterAnim.cancelled
      return { x: 760, y: 400, left: 760, top: 400, right: 980, bottom: 524, width: 220, height: 124, toJSON: () => ({}) } as DOMRect
    })

    const swapBtn = pip.querySelector<HTMLElement>('.pip-swap')!
    fireEvent.pointerDown(swapBtn, { button: 0, pointerId: 1, clientX: 800, clientY: 450 })
    expect(enterAnim.cancel).toHaveBeenCalledTimes(1)
    expect(cancelledBeforeMeasure).toBe(true)
  })

  it('cancels both CameraOverlay body and handles animations on drag start and handles config.enabled hide/re-show ghosts (H1 + M1)', async () => {
    const session = makeSession()
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 1000 } })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 600 } })

    const store = new CameraStore(null)
    const config: CameraConfig = {
      crop: { x: 0.05, y: 0.5, w: 0.2, h: 0.2 },
      window: { ...DEFAULT_CAMERA_WINDOW, x: 0.1, y: 0.1, width: 0.2 },
      enabled: true,
      updatedAt: 1,
    }
    store.set('douyu:100', config)
    setCameraStoreForTests(store)
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '100', sourceRoom: '100',
      label: '斗鱼 100', loop: true, viaProxy: false, platform: 'douyu',
    })
    primeMediaElement(session.engine.element('commentary'))
    session.flush()

    let toggleCamera!: (enabled: boolean) => void
    function Harness() {
      const stageRef = useRef<HTMLDivElement | null>(null)
      const camera = useCamera()
      toggleCamera = camera.setEnabled
      return (
        <div className="studio">
          <div className="streams-primary" ref={stageRef}>
            {camera.config && <CameraOverlay config={camera.config} onWindow={camera.setWindow} stageRef={stageRef} resetToken={camera.windowResetToken} />}
          </div>
        </div>
      )
    }

    const { container } = render(<SessionProvider session={session}><Harness /></SessionProvider>)
    const overlay = await waitFor(() => container.querySelector<HTMLElement>('.camera-overlay')!)
    const body = overlay.querySelector<HTMLElement>('.camera-body')!
    const handles = overlay.querySelector<HTMLElement>('.camera-handles')!

    const bodyEnter = createdAnimations.find(a => a.el === body)!
    const handlesEnter = createdAnimations.find(a => a.el === handles)!
    expect(bodyEnter).toBeDefined()
    expect(handlesEnter).toBeDefined()

    // Pressing body cancels BOTH body and handles enter animations synchronously.
    fireEvent.pointerDown(body, { button: 0, pointerId: 1, clientX: 120, clientY: 80 })
    expect(bodyEnter.cancel).toHaveBeenCalledTimes(1)
    expect(handlesEnter.cancel).toHaveBeenCalledTimes(1)
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 120, clientY: 80 })

    // Hiding via config.enabled = false (without unmounting CameraOverlay) immediately removes .camera-overlay
    // and schedules a sanitized inert .camera-exit-ghost that is cancelled if re-enabled immediately.
    act(() => { toggleCamera(false) })
    expect(container.querySelector('.camera-overlay')).toBeNull()
    await act(async () => { await Promise.resolve() })
    const ghost = container.querySelector<HTMLElement>('.camera-exit-ghost')
    expect(ghost).not.toBeNull()
    expect(ghost).toHaveAttribute('aria-hidden', 'true')

    act(() => { toggleCamera(true) })
    expect(container.querySelector('.camera-exit-ghost')).toBeNull()
    expect(container.querySelector('.camera-overlay')).not.toBeNull()
  })

  it('spawns no fake Sheet exit ghost and ignores queued native close under React StrictMode, skips live notices when cloning, and cancels old ghost on new Sheet open (M4)', async () => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', '') },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        if (!this.hasAttribute('open')) return
        this.removeAttribute('open')
        // Mirror Chromium's queued native `close` task fired after `dialog.close()`.
        setTimeout(() => { this.dispatchEvent(new Event('close')) }, 0)
      },
    })
    vi.spyOn(HTMLDialogElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 60, left: 100, top: 60, right: 720, bottom: 560, width: 620, height: 500, toJSON: () => ({}),
    } as DOMRect)

    const onCloseFirst = vi.fn()
    const { container, rerender } = render(
      <StrictMode>
        <div className="studio">
          <Sheet title="第一弹窗" onClose={onCloseFirst}>
            <p>弹窗内容</p>
            <div data-notice-center="true">不应被克隆的通知</div>
          </Sheet>
        </div>
      </StrictMode>,
    )

    // StrictMode's simulated unmount must NEVER produce a stray exit ghost OR trigger `onClose` via queued native `close`.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(container.querySelector('.sheet-exit-ghost')).toBeNull()
    expect(onCloseFirst).not.toHaveBeenCalled()

    // Genuine unmount spawns a sanitized exit ghost excluding [data-notice-center].
    rerender(<StrictMode><div className="studio" /></StrictMode>)
    await act(async () => { await Promise.resolve() })
    const ghost = container.querySelector<HTMLElement>('.sheet-exit-ghost')
    expect(ghost).not.toBeNull()
    expect(ghost).toHaveAttribute('aria-hidden', 'true')
    expect(ghost!.textContent).toContain('弹窗内容')
    expect(ghost!.textContent).not.toContain('不应被克隆的通知')

    // Opening a new Sheet synchronously removes any running exit ghost.
    rerender(
      <StrictMode>
        <div className="studio">
          <Sheet title="第二弹窗" onClose={() => {}}><p>新弹窗</p></Sheet>
        </div>
      </StrictMode>,
    )
    expect(container.querySelector('.sheet-exit-ghost')).toBeNull()
  })

  it('slides dismissed notifications out via an inert ghost layer, preserves enter animation across announcement re-renders, handles consecutive mid-FLIP dismisses without jumping, and suppresses enter replay on modal swaps', async () => {
    const dismiss = vi.fn()
    const noticeA = { id: 3, kind: 'info' as const, text: '第一条通知', at: 3 }
    const noticeB = { id: 2, kind: 'info' as const, text: '第二条通知', at: 2 }
    const noticeC = { id: 1, kind: 'info' as const, text: '第三条通知', at: 1 }

    const { container, rerender } = render(
      <div className="studio">
        <NotificationRack sessionNotices={[noticeA, noticeB, noticeC]} onDismissSessionNotice={dismiss} keepLiveRegionMounted />
      </div>,
    )

    // Announcement effect re-renders immediately after mount; brand-new cards must NOT receive data-no-enter on that re-render.
    const cards = [...container.querySelectorAll<HTMLElement>('.toast')]
    expect(cards).toHaveLength(3)
    expect(cards[0]).not.toHaveAttribute('data-no-enter')
    expect(cards[1]).not.toHaveAttribute('data-no-enter')
    expect(cards[2]).not.toHaveAttribute('data-no-enter')

    mockRect(cards[0]!, { left: 600, top: 16, width: 340, height: 48 })
    mockRect(cards[1]!, { left: 600, top: 72, width: 340, height: 48 })
    mockRect(cards[2]!, { left: 600, top: 128, width: 340, height: 48 })

    // Trigger scroll snapshot capture so prevCardSnapshotsRef records initial resting rects.
    fireEvent.scroll(container.querySelector('.notice-center')!)

    // 1. Dismiss noticeA; B shifts 72 -> 16 and C shifts 128 -> 72.
    mockRect(cards[1]!, { left: 600, top: 16, width: 340, height: 48 })
    mockRect(cards[2]!, { left: 600, top: 72, width: 340, height: 48 })
    rerender(
      <div className="studio">
        <NotificationRack sessionNotices={[noticeB, noticeC]} onDismissSessionNotice={dismiss} keepLiveRegionMounted />
      </div>,
    )

    const ghostLayer = document.querySelector<HTMLElement>('.notice-ghost-layer')
    expect(ghostLayer).not.toBeNull()
    expect(ghostLayer).toHaveAttribute('data-notice-center', 'ghost')
    expect(ghostLayer).toHaveAttribute('aria-hidden', 'true')
    const ghostCard = ghostLayer!.querySelector<HTMLElement>('.is-exiting-ghost')
    expect(ghostCard).not.toBeNull()
    expect(ghostCard).not.toHaveAttribute('role')

    const firstFlipC = createdAnimations.find(a => a.el === cards[2])!
    expect(firstFlipC).toBeDefined()
    expect(firstFlipC.keyframes).toEqual([{ transform: 'translateY(56px)' }, { transform: 'translateY(0)' }])

    // 2. While C's first FLIP is STILL mid-flight (+20px visual offset remaining), dismiss noticeB.
    // C's new layout top is 16; before cancelling old FLIP its bounding rect reads 16 + 20 = 36, and after cancel it reads 16.
    // Continuous FLIP must start at (72 - 16) + 20 = 76px (preserving BOTH the new slot delta and in-flight remainder).
    vi.spyOn(cards[2]!, 'getBoundingClientRect').mockImplementation(() => {
      const top = firstFlipC.cancelled ? 16 : 36
      return { x: 600, y: top, left: 600, top, right: 940, bottom: top + 48, width: 340, height: 48, toJSON: () => ({}) } as DOMRect
    })
    createdAnimations = []
    rerender(
      <div className="studio">
        <NotificationRack sessionNotices={[noticeC]} onDismissSessionNotice={dismiss} keepLiveRegionMounted />
      </div>,
    )
    expect(firstFlipC.cancel).toHaveBeenCalled()
    const secondFlipC = createdAnimations.find(a => a.el === cards[2])!
    expect(secondFlipC).toBeDefined()
    expect(secondFlipC.keyframes).toEqual([{ transform: 'translateY(76px)' }, { transform: 'translateY(0)' }])

    // 3. Opening a modal portal moves NoticeRack into the dialog, clears ghosts, and marks surviving card data-no-enter.
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      await act(async () => { await Promise.resolve() })
      expect(document.querySelector('.notice-ghost-layer')).toBeNull()
      const movedCard = dialog.querySelector<HTMLElement>('.toast')!
      expect(movedCard).toHaveAttribute('data-no-enter', 'true')
    } finally {
      dialog.remove()
    }
  })

  it('animates DanmakuSwitch toggle (keeping accessible text 弹), SyncCapsule readout/value split, and SourceChip swap-only badge pop', async () => {
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'test', url: '/test-sources/official.mp4', input: '1', label: '虎牙 1', loop: true, viaProxy: false, platform: 'huya',
    })
    await session.loadSource('commentary', {
      kind: 'test', url: '/test-sources/commentary.mp4', input: '2', label: '斗鱼 2', loop: true, viaProxy: false, platform: 'douyu',
    })
    session.flush()

    const { container } = render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <div className="studio">
            <SourceChip role="official" />
            <SourceChip role="commentary" />
            <SyncCapsule />
            <DanmakuSwitch onTune={() => {}} tuningOpen />
          </div>
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    // No animations fire on initial mount for DanmakuSwitch, SyncCapsule, or SourceChip.
    expect(createdAnimations).toHaveLength(0)

    const dmBtn = screen.getByRole('button', { name: '弹' })
    expect(dmBtn).toHaveAttribute('aria-pressed', 'true')
    expect(container.querySelector('.dm-toggle-burst')).toBeNull()
    fireEvent.click(dmBtn)
    await waitFor(() => expect(dmBtn).toHaveAttribute('aria-pressed', 'false'))
    const offAnim = createdAnimations.find(a => a.el.classList.contains('dm-toggle-glyph'))
    expect(offAnim).toBeDefined()
    expect((offAnim!.keyframes as Keyframe[]).at(-1)).toEqual({ transform: 'scale(1)' })

    // Rapid reverse toggle cancels the in-flight OFF animation and lands cleanly at scale(1) without burst streaks.
    createdAnimations = []
    fireEvent.click(dmBtn)
    await waitFor(() => expect(dmBtn).toHaveAttribute('aria-pressed', 'true'))
    expect(offAnim!.cancel).toHaveBeenCalledTimes(1)
    const onAnim = createdAnimations.find(a => a.el.classList.contains('dm-toggle-glyph'))
    expect(onAnim).toBeDefined()
    expect((onAnim!.keyframes as Keyframe[]).at(-1)).toEqual({ transform: 'scale(1)' })
    expect(container.querySelector('.dm-toggle-burst')).toBeNull()

    // Role swap between loaded sources triggers 主 badge pop on newly active commentary chip.
    createdAnimations = []
    act(() => { session.swapRoles(); session.flush() })
    const commentaryBadge = container.querySelector('.chip[data-role="commentary"] .chip-main')!
    expect(createdAnimations.some(a => a.el === commentaryBadge)).toBe(true)

    // Offset change animates .capsule-value (transform) and .capsule-readout (background tint) independently.
    createdAnimations = []
    act(() => { void session.applyOffset(2.5); session.flush() })
    expect(createdAnimations.some(a => a.el.classList.contains('capsule-value'))).toBe(true)
    expect(createdAnimations.some(a => a.el.classList.contains('capsule-readout'))).toBe(true)
  })

  it('cancels Favorites add-enter WAAPI before drag starts and uses full-rooms identity for add/remove ghosts (H2 + M5)', async () => {
    const session = makeSession()
    const baseRoom = (id: string, nickname: string, title: string): SavedRoom => ({
      id,
      role: 'official',
      input: id,
      platform: 'douyu',
      label: nickname,
      savedAt: 1000,
      metadata: {
        roomId: id,
        url: `https://www.douyu.com/${id}`,
        nickname,
        title,
        avatarUrl: null,
        coverUrl: null,
        status: 'live',
        lastStartedAt: 500,
        startTimeSource: 'platform',
        collectedAt: 1000,
      },
    })
    let rooms = [baseRoom('r1', '主播甲', '旧标题'), baseRoom('r2', '主播乙', '比赛直播')]
    const listeners = new Set<(event: FeatureEvent) => void>()
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn(async (method: string, args: unknown) => {
        if (method === 'listSavedRooms') return { ok: true, value: structuredClone(rooms) }
        if (method === 'removeSavedRoom') {
          rooms = rooms.filter(item => item.id !== (args as { id: string }).id)
          return { ok: true, value: { removed: true } }
        }
        return { ok: true, value: structuredClone(rooms) }
      }),
      subscribeFeatures: (listener: (event: FeatureEvent) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    })
    const publish = (): void => {
      act(() => {
        for (const listener of listeners) listener({ topic: 'saved-rooms', data: { rooms: structuredClone(rooms) } })
      })
    }

    const { container } = render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <div className="studio">
            <Favorites onClose={() => {}} />
          </div>
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    await screen.findByText('主播甲')
    const body = container.querySelector<HTMLElement>('.favorites-body')!
    mockRect(body, { left: 0, top: 0, width: 600, height: 500 })
    const initialCards = [...container.querySelectorAll<HTMLElement>('.favorite-card')]
    mockRect(initialCards[0]!, { left: 24, top: 100, width: 550, height: 80 })
    mockRect(initialCards[1]!, { left: 24, top: 192, width: 550, height: 80 })
    fireEvent.scroll(body)

    // 1. Add a new room -> plays enter WAAPI on new card; starting drag on it synchronously cancels the enter WAAPI BEFORE reading geometry.
    createdAnimations = []
    rooms = [baseRoom('r3', '新主播丙', '刚开播'), ...rooms]
    publish()
    const newCard = container.querySelector<HTMLElement>('.favorite-card[data-room-id="r3"]')!
    const addAnim = createdAnimations.find(a => a.el === newCard)!
    expect(addAnim).toBeDefined()

    let cancelledBeforeRead = false
    vi.spyOn(newCard, 'getBoundingClientRect').mockImplementation(() => {
      cancelledBeforeRead = addAnim.cancelled
      return { x: 24, y: 100, left: 24, top: 100, right: 574, bottom: 180, width: 550, height: 80, toJSON: () => ({}) } as DOMRect
    })
    fireEvent.pointerDown(newCard, { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 60, clientY: 120 })
    expect(addAnim.cancel).toHaveBeenCalledTimes(1)
    expect(cancelledBeforeRead).toBe(true)
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 60, clientY: 120 })

    // 2. Metadata update matching/unmatching an active search query must NOT spawn fake add/remove ghosts (M5).
    fireEvent.change(screen.getByLabelText('搜索收藏直播间'), { target: { value: '比赛' } })
    expect(screen.queryByText('主播甲')).toBeNull()
    expect(screen.getByText('主播乙')).toBeInTheDocument()
    createdAnimations = []
    rooms = rooms.map(item => (item.id === 'r1' ? { ...item, metadata: { ...item.metadata!, title: '比赛热身' } } : item))
    publish()
    expect(screen.getByText('主播甲')).toBeInTheDocument()
    expect(container.querySelector('.favorite-card-exit-ghost')).toBeNull()
    expect(createdAnimations).toHaveLength(0)

    // 3. Consecutive unfavorites without intermediate scroll events: resting snapshots must be captured BEFORE starting new FLIPs
    // so a second remove after the first FLIP finishes spawns its ghost at the updated resting slot (top 100, NOT stale 192).
    fireEvent.change(screen.getByLabelText('搜索收藏直播间'), { target: { value: '' } })
    const card3 = container.querySelector<HTMLElement>('.favorite-card[data-room-id="r3"]')!
    const card1 = container.querySelector<HTMLElement>('.favorite-card[data-room-id="r1"]')!
    const card2 = container.querySelector<HTMLElement>('.favorite-card[data-room-id="r2"]')!
    mockRect(card3, { left: 24, top: 100, width: 550, height: 80 })
    mockRect(card1, { left: 24, top: 192, width: 550, height: 80 })
    mockRect(card2, { left: 24, top: 284, width: 550, height: 80 })
    fireEvent.scroll(body)

    // Remove first card (r3) -> r1 rests at 100, r2 rests at 192 (simulate transformed t=0 rect if queried AFTER animate).
    let card1Animating = false
    let card2Animating = false
    vi.spyOn(card1, 'getBoundingClientRect').mockImplementation(() => {
      const top = card1Animating ? 192 : 100
      return { x: 24, y: top, left: 24, top, right: 574, bottom: top + 80, width: 550, height: 80, toJSON: () => ({}) } as DOMRect
    })
    vi.spyOn(card2, 'getBoundingClientRect').mockImplementation(() => {
      const top = card2Animating ? 284 : 192
      return { x: 24, y: top, left: 24, top, right: 574, bottom: top + 80, width: 550, height: 80, toJSON: () => ({}) } as DOMRect
    })
    const origAnimate = Element.prototype.animate
    vi.spyOn(Element.prototype, 'animate').mockImplementation(function (this: Element, kf, opts) {
      if (this === card1) card1Animating = true
      if (this === card2) card2Animating = true
      const anim = origAnimate.call(this, kf, opts)
      const origOnFinish = anim.onfinish
      anim.onfinish = (ev) => {
        if (this === card1) card1Animating = false
        if (this === card2) card2Animating = false
        origOnFinish?.call(anim, ev)
      }
      return anim
    })

    createdAnimations = []
    rooms = rooms.filter(item => item.id !== 'r3')
    publish()
    const firstGhost = body.querySelector<HTMLElement>('.favorite-card-exit-ghost')
    expect(firstGhost).not.toBeNull()
    expect(firstGhost).toHaveAttribute('aria-hidden', 'true')
    expect(firstGhost!.tagName).toBe('DIV')
    expect(firstGhost!.style.top).toBe('100px')

    // Finish first round of FLIP & ghost animations (with NO scroll event in between).
    for (const anim of [...createdAnimations]) anim.finish()
    card1Animating = false
    card2Animating = false
    expect(body.querySelector('.favorite-card-exit-ghost')).toBeNull()

    // Remove the new first card (r1): its ghost MUST appear at top=100px (updated resting slot) and r2 must FLIP 192 -> 100 (delta 92px).
    mockRect(card2, { left: 24, top: 100, width: 550, height: 80 })
    createdAnimations = []
    rooms = rooms.filter(item => item.id !== 'r1')
    publish()
    const secondGhost = body.querySelector<HTMLElement>('.favorite-card-exit-ghost')
    expect(secondGhost).not.toBeNull()
    expect(secondGhost!.style.top).toBe('100px')
    const card2Flip = createdAnimations.find(a => a.el === card2)
    expect(card2Flip).toBeDefined()
    expect(card2Flip!.keyframes).toEqual([{ transform: 'translateY(92px)' }, { transform: 'translateY(0)' }])
  })

  it('respects prefers-reduced-motion across WAAPI helpers, Segmented, and SideTabs', () => {
    reducedMotion = true
    const session = makeSession()
    render(
      <SessionProvider session={session}>
        <div className="studio">
          <DanmakuSwitch onTune={() => {}} />
          <Segmented label="测试分段" value="a" onChange={() => {}} options={[{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }]} />
          <SideTabs label="测试侧栏" value="one" onChange={() => {}} tabs={[{ id: 'one', label: '一' }, { id: 'two', label: '二' }]}>
            <p>内容</p>
          </SideTabs>
        </div>
      </SessionProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: '弹' }))
    expect(createdAnimations).toHaveLength(0)
  })

  it('preserves Sheet tab roles, button enabled look, scroll offsets, focus restore, and backdrop vs popover close ordering', async () => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', '') },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open') },
    })
    vi.spyOn(HTMLDialogElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 60, left: 100, top: 60, right: 720, bottom: 560, width: 620, height: 500, toJSON: () => ({}),
    } as DOMRect)

    const onClose = vi.fn()
    function Harness() {
      const [open, setOpen] = useState(false)
      const [subPopOpen, setSubPopOpen] = useState(false)
      return (
        <div className="studio">
          <button type="button" onClick={() => setOpen(true)}>打开弹窗</button>
          {open && (
            <Sheet title="赛程" onClose={() => { onClose(); setOpen(false) }} wide>
              <div className="side-nav" data-testid="scroller">
                <div role="tablist" aria-label="赛事">
                  <button type="button" role="tab" aria-selected="true" className="is-on">PGL Major</button>
                </div>
              </div>
              {subPopOpen && <div className="pop" data-popover-open="true">子菜单</div>}
              <button type="button" onClick={() => setSubPopOpen(v => !v)}>切换子菜单</button>
              <div data-notice-center="true" popover="manual">手动通知</div>
            </Sheet>
          )}
        </div>
      )
    }

    const { container } = render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开弹窗' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '赛程' }) as HTMLDialogElement
    const scroller = screen.getByTestId('scroller')
    scroller.scrollTop = 180

    // 1. Open nested popover inside Sheet -> backdrop click must NOT close Sheet while auto popover is open.
    fireEvent.click(screen.getByRole('button', { name: '切换子菜单' }))
    fireEvent.pointerDown(dialog, { button: 0, pointerId: 1, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(dialog, { button: 0, pointerId: 1, clientX: 20, clientY: 20 })
    fireEvent.click(dialog, { clientX: 20, clientY: 20 })
    expect(onClose).not.toHaveBeenCalled()

    // 2. Drag starting inside card and releasing on backdrop must NOT close Sheet.
    fireEvent.click(screen.getByRole('button', { name: '切换子菜单' }))
    fireEvent.pointerDown(dialog, { button: 0, pointerId: 2, clientX: 300, clientY: 300 })
    fireEvent.pointerUp(dialog, { button: 0, pointerId: 2, clientX: 20, clientY: 20 })
    fireEvent.click(dialog, { clientX: 20, clientY: 20 })
    expect(onClose).not.toHaveBeenCalled()

    // 3. Valid backdrop click (with manual NotificationCenter still present) closes Sheet synchronously,
    // restores focus to trigger, preserves [role='tablist']/[role='tab'], avoids disabling buttons, and keeps scrollTop.
    fireEvent.pointerDown(dialog, { button: 0, pointerId: 3, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(dialog, { button: 0, pointerId: 3, clientX: 20, clientY: 20 })
    fireEvent.click(dialog, { clientX: 20, clientY: 20 })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger)

    await act(async () => { await Promise.resolve() })
    const ghost = container.querySelector<HTMLElement>('.sheet-exit-ghost')!
    expect(ghost).not.toBeNull()
    expect(ghost.querySelector('[role="tablist"]')).not.toBeNull()
    expect(ghost.querySelector('[role="tab"]')).not.toBeNull()
    expect(ghost.querySelector<HTMLButtonElement>('[role="tab"]')!.disabled).toBe(false)
    expect(ghost.querySelector<HTMLElement>('[data-testid="scroller"]')!.scrollTop).toBe(180)
    expect(ghost.textContent).not.toContain('手动通知')
  })

  it('animates Intake bare-room ask exit, keeps input focus on platform click, and FLIPs NotificationRack siblings on same-ID height updates', () => {
    const session = makeSession()
    const { container, rerender } = render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <div className="studio">
            <Intake onClose={() => {}} onSchedule={() => {}} />
          </div>
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const input = screen.getByLabelText('直播间链接') as HTMLInputElement
    input.focus()
    fireEvent.change(input, { target: { value: '6657' } })

    const douyuBtn = screen.getByRole('radio', { name: '斗鱼' })
    const downEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
    douyuBtn.dispatchEvent(downEvt)
    expect(downEvt.defaultPrevented).toBe(true)

    fireEvent.change(input, { target: { value: '' } })
    const leavingAsk = container.querySelector<HTMLElement>('.intake-ask.is-leaving')
    expect(leavingAsk).not.toBeNull()
    expect(leavingAsk).toHaveAttribute('aria-hidden', 'true')
    expect(leavingAsk!.textContent).toContain('房间 6657 属于')

    // Same-ID PersistentNotice text/height update smoothly FLIPs sibling cards below it.
    const makeNotice = (text: string): PersistentNotice => ({
      id: 'playback-recovery',
      kind: 'warn',
      role: 'status',
      ariaLabel: '同步恢复提示',
      text,
      actions: [{ label: '重新对齐', tone: 'solid', onClick: () => {} }],
    })
    const sibling = { id: 1, kind: 'info' as const, text: '下方提示', at: 1 }
    rerender(
      <div className="studio">
        <NotificationRack persistentNotices={[makeNotice('重新连接后，两路可能错开了')]} sessionNotices={[sibling]} />
      </div>,
    )
    const cards = [...container.querySelectorAll<HTMLElement>('.toast')]
    mockRect(cards[0]!, { left: 600, top: 16, width: 340, height: 76 })
    mockRect(cards[1]!, { left: 600, top: 100, width: 340, height: 48 })
    fireEvent.scroll(container.querySelector('.notice-center')!)

    createdAnimations = []
    mockRect(cards[0]!, { left: 600, top: 16, width: 340, height: 112 })
    mockRect(cards[1]!, { left: 600, top: 136, width: 340, height: 48 })
    rerender(
      <div className="studio">
        <NotificationRack persistentNotices={[makeNotice('已同步到最新直播进度，但两路仍相差约 75 秒（超出 60 秒），请稍后重新对齐')]} sessionNotices={[sibling]} />
      </div>,
    )
    const siblingFlip = createdAnimations.find(a => a.el === cards[1])
    expect(siblingFlip).toBeDefined()
    expect(siblingFlip!.keyframes).toEqual([{ transform: 'translateY(-36px)' }, { transform: 'translateY(0)' }])
  })
})
