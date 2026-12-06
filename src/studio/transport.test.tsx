import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { Session, type SessionSnapshot } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { primeMediaElement } from '../test/setup'
import { Timeline, Volumes } from './transport'

let session: Session
let snapshot: SessionSnapshot
let useRealSession = false
vi.mock('../app/SessionContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/SessionContext')>()
  return {
    ...actual,
    useSession: () => (useRealSession ? actual.useSession() : session),
    useSessionSnapshot: () => (useRealSession ? actual.useSessionSnapshot() : snapshot),
  }
})

beforeEach(() => {
  useRealSession = false
  session = new Session({ createSampler: () => null })
  const initial = session.flush()
  snapshot = { ...initial, media: { ...initial.media,
    official: { ...initial.media.official, currentTime: 100, bufferedEnd: 600, timebase: { kind: 'vod', duration: 600 } } } }
  vi.spyOn(session, 'seekPlaybackTo').mockResolvedValue(true)
})
afterEach(() => { useRealSession = false; cleanup(); session.dispose() })

describe('timeline keyboard commits', () => {
  beforeEach(() => {
    vi.spyOn(session, 'flush').mockImplementation(() => snapshot)
  })
  it('keeps automatic alignment authorized when Tab moves focus onto the slider', async () => {
    render(<><button type="button">前一项</button><Timeline /></>)
    const user = userEvent.setup()
    screen.getByRole('button', { name: '前一项' }).focus()
    await user.tab()
    expect(screen.getByRole('slider', { name: '播放进度' })).toHaveFocus()
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
    expect(session.autoSync.autoApplyAuthorized).toBe(true)
  })

  it.each(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'])('commits a changed value on %s release', key => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.keyUp(slider, { key })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 40)
  })

  it.each(['Tab', 'Shift', 'Escape', 'a', 'Enter'])('does not commit a pending drag on unrelated %s release', key => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.keyUp(slider, { key })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
  })

  it('does not seek for an adjustment key without an actual value change and releases drag state', () => {
    const { rerender } = render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.change(slider, { target: { value: '100' } })
    fireEvent.keyUp(slider, { key: 'Home' })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, currentTime: 135 } },
    }
    rerender(<Timeline />)
    expect(slider).toHaveValue('135')
  })

  it('still commits pointer dragging through the session and does not double-commit on bubble to window', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.pointerUp(slider, { pointerId: 1 })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 40)
  })

  it('ignores pointerup without an active pointerdown gesture', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.pointerUp(slider, { pointerId: 1 })
    fireEvent.pointerUp(window, { pointerId: 1 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
  })

  it('commits once when pointer is released outside on window and releases pending thumb after settlement', async () => {
    const { rerender } = render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 })
    fireEvent.change(slider, { target: { value: '42' } })
    fireEvent.pointerUp(window, { pointerId: 1 })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 42)
    await act(async () => { await Promise.resolve() })

    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, currentTime: 180 } },
    }
    rerender(<Timeline />)
    expect(slider).toHaveValue('180')
  })

  it('does not seek on pointerdown/pointerup with no value change even while live window slides', () => {
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: true,
          currentTime: 150,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
      },
    }
    const { rerender } = render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 })
    // Live window slides forward while pointer stays down without dragging.
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: {
          ...snapshot.media.official,
          currentTime: 156,
          bufferedEnd: 206,
          timebase: { kind: 'live', seekableStart: 26, seekableEnd: 206 },
        },
      },
    }
    rerender(<Timeline />)
    fireEvent.pointerUp(window, { pointerId: 1 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
    expect(slider).toHaveValue('156')
  })

  it('ignores mismatched pointerIds and second pointerdowns while original pointer finishes cleanly', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 1 })
    fireEvent.change(slider, { target: { value: '48' } })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 2 })
    fireEvent.pointerUp(window, { pointerId: 2 })
    fireEvent.pointerCancel(window, { button: -1, pointerId: 2 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    fireEvent.pointerUp(window, { pointerId: 1 })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 48)
  })

  it('cancels pointer drags on pointercancel (without button=0), slider blur, and window blur without seeking', async () => {
    const { rerender } = render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 3 })
    fireEvent.change(slider, { target: { value: '60' } })
    fireEvent.pointerCancel(slider, { button: -1, pointerId: 3 })
    fireEvent.pointerUp(window, { pointerId: 3 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, currentTime: 190 } },
    }
    rerender(<Timeline />)
    expect(slider).toHaveValue('190')

    // Slider blur mid-pointer-drag clears preview, ignores stray change, does not seek on release, and allows next drag.
    fireEvent.pointerDown(slider, { button: 0, pointerId: 31 })
    fireEvent.change(slider, { target: { value: '65' } })
    fireEvent.blur(slider)
    expect(slider).toHaveValue('190')
    fireEvent.change(slider, { target: { value: '70' } })
    fireEvent.pointerUp(window, { pointerId: 31 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    // Window blur mid-pointer-drag cancels even if pointerup is lost outside the window;
    // once the window regains focus, both keyboard and the next pointer drag work normally.
    fireEvent.pointerDown(slider, { button: 0, pointerId: 32 })
    fireEvent.change(slider, { target: { value: '75' } })
    fireEvent.blur(window)
    expect(slider).toHaveValue('190')
    fireEvent.change(slider, { target: { value: '80' } })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    // Window regains focus without ever receiving pointerup for pointer 32.
    fireEvent.focus(window)
    fireEvent.change(slider, { target: { value: '120' } })
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 120)
    await act(async () => { await Promise.resolve() })
    vi.mocked(session.seekPlaybackTo).mockClear()

    // Keyboard uncommitted draft clears on blur without seeking.
    fireEvent.change(slider, { target: { value: '55' } })
    fireEvent.blur(slider)
    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, currentTime: 210 } },
    }
    rerender(<Timeline />)
    expect(slider).toHaveValue('210')
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    // Next normal drag after blur cancellations commits cleanly.
    fireEvent.pointerDown(slider, { button: 0, pointerId: 33 })
    fireEvent.change(slider, { target: { value: '88' } })
    fireEvent.pointerUp(window, { pointerId: 33 })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 88)
  })

  it('cancels an active pointer drag on Escape, ignores arrow keys and remaining drag changes until release, and allows the next drag', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 4 })
    fireEvent.change(slider, { target: { value: '50' } })
    fireEvent.keyUp(slider, { key: 'Escape' })
    expect(slider).toHaveValue('100')
    // Pressing an arrow key while the cancelled pointer is still held must NOT turn subsequent drag changes into a keyboard commit.
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    fireEvent.change(slider, { target: { value: '60' } })
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    fireEvent.pointerUp(window, { pointerId: 4 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    // Next normal drag works as expected.
    fireEvent.pointerDown(slider, { button: 0, pointerId: 5 })
    fireEvent.change(slider, { target: { value: '75' } })
    fireEvent.pointerUp(window, { pointerId: 5 })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 75)
  })

  it('keeps pointer and keyboard gestures mutually exclusive and uses pointerdown DOM value as startValue', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    // Keyboard moves preview 100 -> 110; pointer starts at 110, drags to 60 and back to 110 -> no seek.
    fireEvent.change(slider, { target: { value: '110' } })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 6 })
    fireEvent.change(slider, { target: { value: '60' } })
    fireEvent.change(slider, { target: { value: '110' } })
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    fireEvent.pointerUp(window, { pointerId: 6 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
    expect(slider).toHaveValue('100')

    // Keyboard moves preview 100 -> 110; pointer takes over and drags to 45 -> commits once.
    fireEvent.change(slider, { target: { value: '110' } })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 61 })
    fireEvent.change(slider, { target: { value: '45' } })
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
    fireEvent.pointerUp(window, { pointerId: 61 })
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 45)
  })

  it('ignores stale same-value seek completion and recovers from sync throws and async rejections', async () => {
    let resolveFirst!: (ok: boolean) => void
    let resolveThird!: (ok: boolean) => void
    const seekMock = vi.mocked(session.seekPlaybackTo)
    seekMock
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(() => new Promise(resolve => { resolveThird = resolve }))
    const { rerender } = render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })

    // Seek #1 to 40 (slow), Seek #2 to 60 (fast), Seek #3 back to 40 (slow):
    // stale Seek #1 settling with the same target value 40 must NOT clear Seek #3's pending thumb.
    fireEvent.pointerDown(slider, { button: 0, pointerId: 7 })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.pointerUp(slider, { pointerId: 7 })
    expect(slider).toHaveValue('40')

    fireEvent.pointerDown(slider, { button: 0, pointerId: 8 })
    fireEvent.change(slider, { target: { value: '60' } })
    fireEvent.pointerUp(slider, { pointerId: 8 })
    await act(async () => { await Promise.resolve() })
    expect(slider).toHaveValue('100')

    fireEvent.pointerDown(slider, { button: 0, pointerId: 13 })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.pointerUp(slider, { pointerId: 13 })
    expect(slider).toHaveValue('40')

    await act(async () => { resolveFirst(true); await Promise.resolve() })
    expect(slider).toHaveValue('40')
    await act(async () => { resolveThird(true); await Promise.resolve() })
    expect(slider).toHaveValue('100')

    // Sync throw clears pending thumb cleanly.
    seekMock.mockImplementationOnce(() => { throw new Error('sync seek crash') })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 9 })
    fireEvent.change(slider, { target: { value: '30' } })
    fireEvent.pointerUp(slider, { pointerId: 9 })
    expect(slider).toHaveValue('100')

    // Async rejection clears pending thumb cleanly without unhandled rejection.
    seekMock.mockRejectedValueOnce(new Error('async seek fail'))
    fireEvent.pointerDown(slider, { button: 0, pointerId: 10 })
    fireEvent.change(slider, { target: { value: '35' } })
    fireEvent.pointerUp(slider, { pointerId: 10 })
    await act(async () => { await Promise.resolve() })
    rerender(<Timeline />)
    expect(slider).toHaveValue('100')
  })

  it('invalidates gesture on source reload or role swap so continued drag events neither seek nor freeze playback', () => {
    const { rerender } = render(<Timeline />)
    let slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 11 })
    fireEvent.change(slider, { target: { value: '42' } })
    session.beginSourceChange('official')
    rerender(<Timeline />)
    slider = screen.getByRole('slider', { name: '播放进度' })
    // Continued drag change + release after source reload must not create a keyboard gesture or seek.
    fireEvent.change(slider, { target: { value: '48' } })
    fireEvent.pointerUp(window, { pointerId: 11 })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()

    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, currentTime: 165 } },
    }
    rerender(<Timeline />)
    expect(screen.getByRole('slider', { name: '播放进度' })).toHaveValue('165')
  })

  it('clears active gesture and pending seek when timebase disappears and ignores stale seek settlement', async () => {
    let resolveSeek!: (ok: boolean) => void
    vi.mocked(session.seekPlaybackTo).mockImplementationOnce(() => new Promise(resolve => { resolveSeek = resolve }))
    const { rerender } = render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.pointerDown(slider, { button: 0, pointerId: 14 })
    fireEvent.change(slider, { target: { value: '42' } })
    fireEvent.pointerUp(slider, { pointerId: 14 })
    expect(slider).toHaveValue('42')

    // Timebase disappears while seek is still pending, then returns at currentTime 250.
    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, timebase: null } },
    }
    rerender(<Timeline />)
    expect(screen.queryByRole('slider', { name: '播放进度' })).toBeNull()

    snapshot = {
      ...snapshot,
      media: { ...snapshot.media, official: { ...snapshot.media.official, currentTime: 250, timebase: { kind: 'vod', duration: 600 } } },
    }
    rerender(<Timeline />)
    expect(screen.getByRole('slider', { name: '播放进度' })).toHaveValue('250')
    await act(async () => { resolveSeek(true); await Promise.resolve() })
    expect(screen.getByRole('slider', { name: '播放进度' })).toHaveValue('250')
  })

  it('aborts commit if swapRoles happens synchronously in the same call stack before release', async () => {
    useRealSession = true
    const real = new Session({ createSampler: () => null })
    try {
      await real.loadSource('official', { kind: 'test', url: '/test-sources/official.mp4', input: 'o', label: 'o', loop: true, viaProxy: false, platform: 'test' })
      await real.loadSource('commentary', { kind: 'test', url: '/test-sources/commentary.mp4', input: 'c', label: 'c', loop: true, viaProxy: false, platform: 'test' })
      primeMediaElement(real.engine.element('official'), { duration: 600, currentTime: 100 })
      primeMediaElement(real.engine.element('commentary'), { duration: 600, currentTime: 200 })
      real.flush()
      const seekSpy = vi.spyOn(real, 'seekPlaybackTo').mockResolvedValue(true)

      render(<SessionProvider session={real}><Timeline /></SessionProvider>)
      const slider = screen.getByRole('slider', { name: '播放进度' })
      fireEvent.pointerDown(slider, { button: 0, pointerId: 12 })
      fireEvent.change(slider, { target: { value: '42' } })
      // Swap roles synchronously WITHOUT waiting for React re-render or microtask notify.
      real.swapRoles()
      fireEvent.pointerUp(window, { pointerId: 12 })
      expect(seekSpy).not.toHaveBeenCalled()
    } finally {
      real.dispose()
    }
  })

  it('maps live timeline 100% to the safe live target and preserves whitespace when main is rewound for alignment', () => {
    snapshot = {
      ...snapshot,
      offsetSeconds: 12,
      requestedOffsetSeconds: 12,
      media: {
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: true,
          currentTime: 185,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
        commentary: {
          ...snapshot.media.commentary,
          status: 'ready',
          isLive: true,
          currentTime: 97,
          bufferedEnd: 100,
          timebase: { kind: 'live', seekableStart: 0, seekableEnd: 100 },
        },
      },
    }
    const { container, rerender } = render(<Timeline />)
    expect(screen.getByRole('button', { name: '追新' })).toBeInTheDocument()
    expect(screen.queryByText(/落后/)).toBeNull()
    // Safe live target for official is 197 (200 - 3): slider max aligns to 197, so rewound playhead (185) keeps real whitespace.
    const slider = screen.getByRole('slider', { name: '播放进度' })
    expect(Number(slider.getAttribute('max'))).toBeCloseTo(197, 2)
    const played = container.querySelector('.timeline-played') as HTMLElement
    expect(parseFloat(played.style.width)).toBeCloseTo(((185 - 20) / (197 - 20)) * 100, 1)

    // When official itself sits at its safe live target (197), played bar fills to 100%.
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: { ...snapshot.media.official, currentTime: 197 },
      },
    }
    rerender(<Timeline />)
    expect(parseFloat((container.querySelector('.timeline-played') as HTMLElement).style.width)).toBeCloseTo(100, 2)

    // When official sits ahead of its safe live target (199 > 197), right end expands to 199 and never shrinks backwards.
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: { ...snapshot.media.official, currentTime: 199 },
      },
    }
    rerender(<Timeline />)
    expect(Number(screen.getByRole('slider', { name: '播放进度' }).getAttribute('max'))).toBeCloseTo(199, 2)
    expect(parseFloat((container.querySelector('.timeline-played') as HTMLElement).style.width)).toBeCloseTo(100, 2)
  })

  it('uses 4 s enter / 1.5 s exit hysteresis with liveTailSeal phase smoothing to avoid GOP lag flicker', () => {
    snapshot = {
      ...snapshot,
      liveTailSeal: { official: { tail: 200, elapsedSeconds: 3 }, commentary: null },
      media: {
        ...snapshot.media,
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: true,
          descriptor: {
            kind: 'hls',
            url: 'app://app/buffer/s/official/index.m3u8',
            input: 'douyu:100',
            label: '官方直播',
            loop: false,
            viaProxy: false,
          },
          segmentDuration: 4,
          // Static target = 193.5, with 3 s seal phase -> 196.5; playhead at 193.0 lags 3.5 s (< 4 s enter).
          currentTime: 193.0,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
      },
    }
    const { rerender } = render(<Timeline />)
    expect(screen.getByRole('button', { name: '追新' })).toBeInTheDocument()
    expect(screen.queryByText(/落后/)).toBeNull()

    // Crosses 4 s threshold (196.5 - 192.2 = 4.3 s) -> enters lagging badge.
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: { ...snapshot.media.official, currentTime: 192.2 },
      },
    }
    rerender(<Timeline />)
    expect(screen.getByRole('button', { name: /追新/ })).toHaveTextContent('落后 4 秒 · 追新')

    // Hysteresis keeps lagging badge active while lag is 2.5 s (between 1.5 s and 4 s).
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: { ...snapshot.media.official, currentTime: 194.0 },
      },
    }
    rerender(<Timeline />)
    expect(screen.getByRole('button', { name: /追新/ })).toHaveTextContent('落后 3 秒 · 追新')

    // Dropping within 1.5 s (196.5 - 195.2 = 1.3 s) returns to normal 追新.
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: { ...snapshot.media.official, currentTime: 195.2 },
      },
    }
    rerender(<Timeline />)
    expect(screen.getByRole('button', { name: '追新' })).toBeInTheDocument()
    expect(screen.queryByText(/落后/)).toBeNull()
  })

  it('offers 追新 when behind >= 4 s and triggers immediate live jump on click', () => {
    const syncLive = vi.spyOn(session, 'syncPlaybackToLive').mockResolvedValue(true)
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: true,
          currentTime: 190,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
      },
    }
    render(<Timeline />)
    const syncBtn = screen.getByRole('button', { name: /追新/ })
    expect(syncBtn).toHaveTextContent('落后 7 秒 · 追新')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official', { immediate: true })
  })

  it('reflects commentary lag on the timeline when unaligned even if mainRole (official) is at live edge', () => {
    const syncLive = vi.spyOn(session, 'syncPlaybackToLive').mockResolvedValue(true)
    snapshot = {
      ...snapshot,
      mainRole: 'official',
      offsetSeconds: 0,
      requestedOffsetSeconds: 0,
      media: {
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: true,
          currentTime: 197,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
        commentary: {
          ...snapshot.media.commentary,
          status: 'ready',
          isLive: true,
          currentTime: 112,
          bufferedEnd: 150,
          timebase: { kind: 'live', seekableStart: 0, seekableEnd: 150 },
        },
      },
    }
    const { rerender } = render(<Timeline />)
    const syncBtn = screen.getByRole('button', { name: /追新/ })
    expect(syncBtn).toHaveTextContent('落后 35 秒 · 追新')
    expect(syncBtn).toHaveAttribute('title', '解说落后约 35 秒，点击立即追到最新进度')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official', { immediate: true })

    // Once commentary catches up, timeline returns to normal 追新.
    snapshot = {
      ...snapshot,
      media: {
        ...snapshot.media,
        commentary: {
          ...snapshot.media.commentary,
          currentTime: 149.3,
        },
      },
    }
    rerender(<Timeline />)
    expect(screen.getByRole('button', { name: '追新' })).toBeInTheDocument()
    expect(screen.queryByText(/落后/)).toBeNull()
  })

  it('shows live sync control for a lagging live commentary stream even when mainRole (official) is VOD', () => {
    const syncLive = vi.spyOn(session, 'syncPlaybackToLive').mockResolvedValue(true)
    snapshot = {
      ...snapshot,
      mainRole: 'official',
      offsetSeconds: 0,
      requestedOffsetSeconds: 0,
      media: {
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: false,
          currentTime: 100,
          bufferedEnd: 600,
          timebase: { kind: 'vod', duration: 600 },
        },
        commentary: {
          ...snapshot.media.commentary,
          status: 'ready',
          isLive: true,
          currentTime: 112,
          bufferedEnd: 150,
          timebase: { kind: 'live', seekableStart: 0, seekableEnd: 150 },
        },
      },
    }
    render(<Timeline />)
    expect(screen.getByText('10:00')).toBeInTheDocument()
    const syncBtn = screen.getByRole('button', { name: /追新/ })
    expect(syncBtn).toHaveTextContent('落后 35 秒 · 追新')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official', { immediate: true })
  })

  it('still shows live sync control for a lagging live peer when mainRole has no timebase yet', () => {
    const syncLive = vi.spyOn(session, 'syncPlaybackToLive').mockResolvedValue(true)
    snapshot = {
      ...snapshot,
      mainRole: 'official',
      offsetSeconds: 0,
      requestedOffsetSeconds: 0,
      media: {
        official: {
          ...snapshot.media.official,
          status: 'loading',
          isLive: false,
          timebase: null,
        },
        commentary: {
          ...snapshot.media.commentary,
          status: 'ready',
          isLive: true,
          currentTime: 112,
          bufferedEnd: 150,
          timebase: { kind: 'live', seekableStart: 0, seekableEnd: 150 },
        },
      },
    }
    const { container } = render(<Timeline />)
    expect(container.querySelector('.timeline')).not.toHaveClass('is-empty')
    const syncBtn = screen.getByRole('button', { name: /追新/ })
    expect(syncBtn).toHaveTextContent('落后 35 秒 · 追新')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official', { immediate: true })
  })

  it('does not show a misleading sync button when live mainRole is aligned with a VOD peer', () => {
    snapshot = {
      ...snapshot,
      mainRole: 'official',
      offsetSeconds: 10,
      requestedOffsetSeconds: 10,
      media: {
        official: {
          ...snapshot.media.official,
          status: 'ready',
          isLive: true,
          currentTime: 189.5,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
        commentary: {
          ...snapshot.media.commentary,
          status: 'ready',
          isLive: false,
          currentTime: 100,
          bufferedEnd: 600,
          timebase: { kind: 'vod', duration: 600 },
        },
      },
    }
    render(<Timeline />)
    expect(screen.queryByRole('button', { name: /追新|直播/ })).toBeNull()
    expect(screen.getByText('直播')).toBeInTheDocument()
  })
})

describe('dock volume controls during cast local mute', () => {
  it('reflects persisted volume and mute state while clearly marking cast local mute override', () => {
    session.setTransientMute('official', true)
    session.setTransientMute('commentary', true)
    snapshot = session.flush()

    const { rerender } = render(<Volumes />)
    const officialSlider = screen.getByRole('slider', { name: '画面音量' })
    const commentaryBtn = screen.getByRole('button', { name: '解说静音' })
    const commentarySlider = screen.getByRole('slider', { name: '解说音量' })
    expect(officialSlider).toHaveValue('0')
    expect(officialSlider).toHaveAttribute('title', '画面已静音（关闭投屏静音或停止投屏后仍保持静音）')
    expect(commentaryBtn).toHaveAttribute('aria-pressed', 'false')
    expect(commentaryBtn).toHaveAttribute('title', expect.stringContaining('投屏时已静音本机'))
    expect(commentarySlider).toHaveValue('100')
    expect(commentarySlider).toHaveAttribute('aria-valuetext', '100%（投屏时已静音本机）')
    expect(commentarySlider).toHaveAttribute('title', '解说音量 100%（已记录音量，关闭投屏静音或停止投屏后生效）')
    expect(screen.getAllByText('投屏静音')).toHaveLength(2)

    // Dragging the slider updates persisted volume to 42% without jumping back to 0%, keeping PC muted.
    fireEvent.change(commentarySlider, { target: { value: '42' } })
    snapshot = session.flush()
    rerender(<Volumes />)
    expect(session.settings.volume.commentary).toBeCloseTo(0.42, 3)
    expect(session.settings.muted.commentary).toBe(false)
    expect(session.engine.element('commentary').muted).toBe(true)
    expect(screen.getByRole('slider', { name: '解说音量' })).toHaveValue('42')

    // Clicking "解说静音" actually mutes the persisted setting (matching its label).
    fireEvent.click(screen.getByRole('button', { name: '解说静音' }))
    snapshot = session.flush()
    rerender(<Volumes />)
    expect(session.settings.muted.commentary).toBe(true)
    expect(screen.getByRole('button', { name: '取消解说静音' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('slider', { name: '解说音量' })).toHaveValue('0')
    expect(screen.getByRole('slider', { name: '解说音量' })).toHaveAttribute('title', '解说已静音（关闭投屏静音或停止投屏后仍保持静音）')

    // Clicking "取消解说静音" restores persisted 42% while PC remains transiently muted until cast stops.
    fireEvent.click(screen.getByRole('button', { name: '取消解说静音' }))
    snapshot = session.flush()
    rerender(<Volumes />)
    expect(session.settings.muted.commentary).toBe(false)
    expect(session.settings.volume.commentary).toBeCloseTo(0.42, 3)
    expect(session.engine.element('commentary').muted).toBe(true)
    expect(screen.getByRole('slider', { name: '解说音量' })).toHaveValue('42')
    expect(screen.getByRole('slider', { name: '解说音量' })).toHaveAttribute('title', '解说音量 42%（已记录音量，关闭投屏静音或停止投屏后生效）')

    // Releasing cast transient mute removes the badge and restores PC playback at 42%.
    session.setTransientMute('official', null)
    session.setTransientMute('commentary', null)
    snapshot = session.flush()
    rerender(<Volumes />)
    expect(screen.queryByText('投屏静音')).toBeNull()
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(session.engine.element('commentary').volume).toBeCloseTo(0.42, 3)
  })
})
