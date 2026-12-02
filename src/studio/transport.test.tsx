import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { Session, type SessionSnapshot } from '../app/session'
import { Timeline, Volumes } from './transport'

let session: Session
let snapshot: SessionSnapshot
vi.mock('../app/SessionContext', () => ({ useSession: () => session, useSessionSnapshot: () => snapshot }))

beforeEach(() => {
  session = new Session({ createSampler: () => null })
  const initial = session.flush()
  snapshot = { ...initial, media: { ...initial.media,
    official: { ...initial.media.official, currentTime: 100, bufferedEnd: 600, timebase: { kind: 'vod', duration: 600 } } } }
  vi.spyOn(session, 'seekPlaybackTo').mockResolvedValue(true)
})
afterEach(() => { cleanup(); session.dispose() })

describe('timeline keyboard commits', () => {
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

  it('does not seek for an adjustment key without an actual value change', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    fireEvent.change(slider, { target: { value: '100' } })
    fireEvent.keyUp(slider, { key: 'Home' })
    expect(session.seekPlaybackTo).not.toHaveBeenCalled()
  })

  it('still commits pointer dragging through the session', () => {
    render(<Timeline />)
    const slider = screen.getByRole('slider', { name: '播放进度' })
    fireEvent.change(slider, { target: { value: '40' } })
    fireEvent.pointerUp(slider)
    expect(session.seekPlaybackTo).toHaveBeenCalledExactlyOnceWith('official', 40)
  })

  it('does not falsely report lag when official is held back for alignment while commentary is at live edge', () => {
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
    render(<Timeline />)
    expect(screen.getByRole('button', { name: '直播' })).toBeInTheDocument()
    expect(screen.queryByText(/落后/)).toBeNull()
  })

  it('does not falsely report lag when a 4 s GOP local buffer sits at its safe live margin', () => {
    snapshot = {
      ...snapshot,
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
          currentTime: 193.5,
          bufferedEnd: 200,
          timebase: { kind: 'live', seekableStart: 20, seekableEnd: 200 },
        },
      },
    }
    render(<Timeline />)
    expect(screen.getByRole('button', { name: '直播' })).toBeInTheDocument()
    expect(screen.queryByText(/落后/)).toBeNull()
  })

  it('offers 同步时间 when genuinely behind buffered tail and shows 同步中 1.25× while catching up', () => {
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
    const { rerender } = render(<Timeline />)
    const syncBtn = screen.getByRole('button', { name: /同步时间/ })
    expect(syncBtn).toHaveTextContent('落后 7 秒 · 同步时间')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official')

    snapshot = { ...snapshot, liveCatchingUp: true }
    rerender(<Timeline />)
    expect(screen.getByRole('button', { name: '同步中 1.25×' })).toBeInTheDocument()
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
    const syncBtn = screen.getByRole('button', { name: /同步时间/ })
    expect(syncBtn).toHaveTextContent('落后 35 秒 · 同步时间')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official')

    // Once commentary catches up, timeline returns to 直播.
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
    expect(screen.getByRole('button', { name: '直播' })).toBeInTheDocument()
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
    const syncBtn = screen.getByRole('button', { name: /同步时间/ })
    expect(syncBtn).toHaveTextContent('落后 35 秒 · 同步时间')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official')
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
    const syncBtn = screen.getByRole('button', { name: /同步时间/ })
    expect(syncBtn).toHaveTextContent('落后 35 秒 · 同步时间')
    fireEvent.click(syncBtn)
    expect(syncLive).toHaveBeenCalledWith('official')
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
    expect(screen.queryByRole('button', { name: /同步时间|直播/ })).toBeNull()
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
