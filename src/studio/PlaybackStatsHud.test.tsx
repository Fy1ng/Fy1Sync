import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { primeMediaElement } from '../test/setup'
import { PlaybackStatsHud, PlaybackStatsToggle } from './PlaybackStatsHud'
import { FeedbackEntryProvider } from '../ui/feedbackEntry'
import { useState } from 'react'

const sessions: Session[] = []

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function Harness({ session, defaultOpen = false, readDecoderRuntime }: {
  session: Session
  defaultOpen?: boolean
  readDecoderRuntime?: () => Promise<{ mode: 'hardware' | 'safe-mode' | 'software-decoder'; label: string; detail: string | null }>
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <SessionProvider session={session}>
      <div className="studio">
        <PlaybackStatsToggle open={open} onToggle={() => setOpen(v => !v)} />
        <PlaybackStatsHud open={open} onOpenChange={setOpen} readDecoderRuntime={readDecoderRuntime} />
      </div>
    </SessionProvider>
  )
}

function attachMockRvfc(video: HTMLVideoElement) {
  let handle = 1
  const request = vi.fn((cb: VideoFrameRequestCallback) => {
    void cb
    return handle++
  })
  const cancel = vi.fn()
  Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: request })
  Object.defineProperty(video, 'cancelVideoFrameCallback', { configurable: true, value: cancel })
  return { request, cancel }
}

beforeEach(() => {
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getDecoderPreferences') {
        return { ok: true, value: { mode: 'auto', effectiveMode: 'auto', restartRequired: false, forcedByCommandLine: false } }
      }
      if (method === 'getHardwareAccelerationState') {
        return {
          ok: true,
          value: {
            enabled: true, safeModeActive: false, persistedSafeMode: false, reason: null,
            forcedByCommandLine: false, recoveryPending: false, probing: false, probeTrigger: null,
            canRecover: false, canRestartToRecover: false,
          },
        }
      }
      return { ok: true, value: {} }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PlaybackStatsHud', () => {
  it('mounts zero rVFC loops and zero decoder IPCs while closed, and cancels loops immediately on close', async () => {
    const session = makeSession()
    const officialRvfc = attachMockRvfc(session.engine.element('official'))
    const commentaryRvfc = attachMockRvfc(session.engine.element('commentary'))
    const invoke = window.streamSyncer!.invoke as ReturnType<typeof vi.fn>

    render(<Harness session={session} />)

    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()
    expect(officialRvfc.request).not.toHaveBeenCalled()
    expect(commentaryRvfc.request).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalledWith('getDecoderPreferences', undefined)
    expect(invoke).not.toHaveBeenCalledWith('getHardwareAccelerationState', undefined)

    fireEvent.click(screen.getByRole('button', { name: '播放统计信息' }))
    expect(screen.getByRole('region', { name: '播放统计信息' })).toBeInTheDocument()
    expect(officialRvfc.request).toHaveBeenCalledTimes(1)
    expect(commentaryRvfc.request).toHaveBeenCalledTimes(1)

    await waitFor(() => {
      expect(screen.getByText(/硬件加速（自动解码）/)).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭播放统计信息' }))
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()
    expect(officialRvfc.cancel).toHaveBeenCalledTimes(1)
    expect(commentaryRvfc.cancel).toHaveBeenCalledTimes(1)
  })

  it('toggles via Alt+I while ignoring editable inputs, open modal dialogs, and disabled shortcuts', () => {
    const session = makeSession()
    render(
      <>
        <Harness session={session} />
        <input aria-label="聊天输入框" />
      </>,
    )

    // Blocked when focus is inside an input element.
    const input = screen.getByLabelText('聊天输入框')
    fireEvent.keyDown(input, { code: 'KeyI', key: 'i', altKey: true })
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()

    // Works from window when no modal dialog is open.
    fireEvent.keyDown(window, { code: 'KeyI', key: 'i', altKey: true })
    expect(screen.getByRole('region', { name: '播放统计信息' })).toBeInTheDocument()

    // Blocked while a modal dialog is open.
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      fireEvent.keyDown(window, { code: 'KeyI', key: 'i', altKey: true })
      expect(screen.getByRole('region', { name: '播放统计信息' })).toBeInTheDocument()
    } finally {
      dialog.remove()
    }

    // Blocked while a studio popover (e.g. quality menu or source popover) is open.
    const popover = document.createElement('div')
    popover.setAttribute('data-popover-open', 'true')
    document.body.appendChild(popover)
    try {
      fireEvent.keyDown(window, { code: 'KeyI', key: 'i', altKey: true })
      expect(screen.getByRole('region', { name: '播放统计信息' })).toBeInTheDocument()
    } finally {
      popover.remove()
    }

    // Respects shortcutsEnabled = false.
    session.updateSettings({ shortcutsEnabled: false })
    fireEvent.keyDown(window, { code: 'KeyI', key: 'i', altKey: true })
    expect(screen.getByRole('region', { name: '播放统计信息' })).toBeInTheDocument()

    // Re-enabling shortcuts allows closing with Alt+I.
    session.updateSettings({ shortcutsEnabled: true })
    fireEvent.keyDown(window, { code: 'KeyI', key: 'i', altKey: true })
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()
  })

  it('displays dual-role metrics with separate MSE and local DVR buffers, throttles at 500ms, and copies sanitized summary', async () => {
    vi.useFakeTimers()
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/s1/official/index.m3u8?token=SECRET_URL_TOKEN',
      input: 'https://www.huya.com/660000?wsSecret=SECRET_INPUT',
      label: '虎牙 660000',
      loop: false,
      viaProxy: false,
      platform: 'huya',
      sourceQuality: '14100',
      sourceQualities: [{ id: '14100', label: '2K HDR', videoCodec: 'hevc', hdr: true }],
      videoCodec: 'hevc',
    })
    await session.loadSource('commentary', {
      kind: 'hls',
      url: 'app://app/buffer/s1/commentary/index.m3u8?Cookie=SECRET_COOKIE',
      input: 'https://live.bilibili.com/6',
      label: '哔哩哔哩直播 · 6',
      loop: false,
      viaProxy: false,
      platform: 'bilibili',
      sourceQuality: '30000',
      sourceQualities: [{ id: '30000', label: '杜比', audioCodec: 'eac3' }],
      audioCodec: 'eac3',
    })

    const officialVideo = session.engine.element('official')
    const commentaryVideo = session.engine.element('commentary')
    primeMediaElement(officialVideo, { currentTime: 10, duration: 100 })
    primeMediaElement(commentaryVideo, { currentTime: 20, duration: 100 })
    Object.defineProperties(officialVideo, {
      videoWidth: { configurable: true, value: 2560 },
      videoHeight: { configurable: true, value: 1440 },
      playbackRate: { configurable: true, writable: true, value: 1.25 },
      buffered: { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 13.5 }) },
      requestVideoFrameCallback: { configurable: true, value: undefined },
      getVideoPlaybackQuality: {
        configurable: true,
        value: () => ({ creationTime: 0, totalVideoFrames: 600, droppedVideoFrames: 3, corruptedVideoFrames: 0 }),
      },
    })
    Object.defineProperties(commentaryVideo, {
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 },
      playbackRate: { configurable: true, writable: true, value: 1.0 },
      buffered: { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 22.0 }) },
      requestVideoFrameCallback: { configurable: true, value: undefined },
      getVideoPlaybackQuality: {
        configurable: true,
        value: () => ({ creationTime: 0, totalVideoFrames: 300, droppedVideoFrames: 0, corruptedVideoFrames: 0 }),
      },
    })
    await session.setPlaying(true)
    session.flush()

    const baseSnapshot = session.snapshot
    vi.spyOn(session, 'snapshot', 'get').mockReturnValue({
      ...baseSnapshot,
      buffers: {
        official: { role: 'official', state: 'ready', seconds: 45.0, completeSegments: 22 },
        commentary: { role: 'commentary', state: 'reconnecting', seconds: 8.2, completeSegments: 4 },
      },
      playbackDiagnostics: {
        official: { durationMs: 3200, category: 'playback', hint: '已收到数据但画面未更新', ongoing: false },
        commentary: null,
      },
    })

    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    render(
      <Harness
        session={session}
        defaultOpen
        readDecoderRuntime={async () => ({ mode: 'safe-mode', label: '安全兼容模式（软件渲染）', detail: '已禁用硬件加速' })}
      />,
    )
    await act(async () => { await Promise.resolve() })

    const hud = screen.getByRole('region', { name: '播放统计信息' })
    expect(within(hud).getByText(/安全兼容模式（软件渲染）/)).toBeInTheDocument()

    const officialCard = within(hud).getByRole('region', { name: '画面播放统计' })
    expect(officialCard).toHaveTextContent('2560×1440')
    expect(officialCard).toHaveTextContent('HEVC')
    expect(officialCard).toHaveTextContent('HDR')
    expect(officialCard).toHaveTextContent('1.25x')
    // Separate MSE forward buffer vs backend local DVR buffer.
    expect(officialCard.querySelector('[data-metric="mse-buffer"]')).toHaveTextContent('3.5s')
    expect(officialCard.querySelector('[data-metric="dvr-buffer"]')).toHaveTextContent('45.0s · 就绪')
    expect(officialCard).toHaveTextContent('最近卡顿：播放 · 3.2s')

    const commentaryCard = within(hud).getByRole('region', { name: '解说播放统计' })
    expect(commentaryCard).toHaveTextContent('1920×1080')
    expect(commentaryCard).toHaveTextContent('E-AC-3')
    expect(commentaryCard.querySelector('[data-metric="mse-buffer"]')).toHaveTextContent('2.0s')
    expect(commentaryCard.querySelector('[data-metric="dvr-buffer"]')).toHaveTextContent('8.2s · 重连中')

    // Throttled 500ms tick updates metrics.
    Object.defineProperty(officialVideo, 'buffered', { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 15.2 }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(officialCard.querySelector('[data-metric="mse-buffer"]')).toHaveTextContent('5.2s')

    // Sanitized clipboard summary copy.
    fireEvent.click(screen.getByRole('button', { name: '复制诊断摘要' }))
    await act(async () => { await Promise.resolve() })
    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = writeText.mock.calls[0]![0] as string
    expect(copied).toContain('Fy1Sync 播放统计摘要')
    expect(copied).toContain('MSE 前向缓冲：5.2s | 本地 DVR 缓冲：45.0s（就绪）')
    expect(copied).not.toContain('SECRET_URL_TOKEN')
    expect(copied).not.toContain('SECRET_INPUT')
    expect(copied).not.toContain('SECRET_COOKIE')
    expect(copied).not.toContain('https://')
    expect(screen.getByRole('button', { name: '复制诊断摘要' })).toHaveTextContent('已复制')
  })

  it('ignores late clipboard settlement after the HUD closes without scheduling orphan timers', async () => {
    vi.useFakeTimers()
    const session = makeSession()
    let resolveCopy!: () => void
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => new Promise<void>((resolve) => { resolveCopy = resolve })) },
    })

    render(
      <Harness
        session={session}
        defaultOpen
        readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '复制诊断摘要' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭播放统计信息' }))
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()

    const timersBeforeSettle = vi.getTimerCount()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    await act(async () => {
      resolveCopy()
      await Promise.resolve()
    })
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(timersBeforeSettle)
  })

  it('displays relative time for stalls within 1 minute and hides stalls older than 1 minute', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T12:00:00.000Z'))
    const now = Date.now()
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/s2/official/index.m3u8',
      input: 'https://www.huya.com/660000',
      label: '虎牙 660000',
      loop: false,
      viaProxy: false,
      platform: 'huya',
    })
    await session.setPlaying(true)
    session.flush()

    const baseSnapshot = session.snapshot
    vi.spyOn(session, 'snapshot', 'get').mockReturnValue({
      ...baseSnapshot,
      playbackDiagnostics: {
        official: {
          durationMs: 2000,
          category: 'playback',
          hint: '已收到数据但画面未更新',
          ongoing: false,
          startedAt: now - 14_000,
          endedAt: now - 12_000,
        },
        commentary: null,
      },
    })

    render(
      <Harness
        session={session}
        defaultOpen
        readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
      />,
    )
    await act(async () => { await Promise.resolve() })

    const officialCard = screen.getByRole('region', { name: '画面播放统计' })
    expect(officialCard).toHaveTextContent('最近卡顿：播放 · 2.0s · 12 秒前 · 已收到数据但画面未更新')

    // After 49 more seconds (total 61s since stall ended), the stall expires from the 1-minute window.
    await act(async () => { await vi.advanceTimersByTimeAsync(49_000) })
    expect(officialCard).not.toHaveTextContent('最近卡顿')
  })

  it('starts background sampling automatically when a stream starts playing while closed, showing live FPS immediately on open', async () => {
    vi.useFakeTimers()
    const session = makeSession()
    const officialVideo = session.engine.element('official')
    let frames = 100
    Object.defineProperties(officialVideo, {
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 },
      requestVideoFrameCallback: { configurable: true, value: undefined },
      getVideoPlaybackQuality: {
        configurable: true,
        value: () => ({ creationTime: 0, totalVideoFrames: frames, droppedVideoFrames: 2, corruptedVideoFrames: 0 }),
      },
    })

    render(
      <Harness
        session={session}
        defaultOpen={false}
        readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
      />,
    )
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()

    await act(async () => {
      await session.loadSource('official', {
        kind: 'progressive',
        url: 'https://example.test/official.mp4',
        input: 'https://www.huya.com/825801',
        label: '虎牙 完美世界电竞频道一',
        loop: false,
        viaProxy: false,
        platform: 'huya',
      })
      primeMediaElement(officialVideo, { currentTime: 10, duration: 100 })
      officialVideo.dispatchEvent(new Event('loadeddata'))
      await session.setPlaying(true)
      session.flush()
    })
    expect(session.snapshot.media.official.firstFrame).toBe(true)

    // Background sampling runs while HUD is still closed: advance 2 ticks with frame progression.
    frames = 130
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    frames = 160
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()

    // Opening HUD immediately displays already-sampled FPS & drop counters without waiting for another tick.
    fireEvent.click(screen.getByRole('button', { name: '播放统计信息' }))
    const hud = screen.getByRole('region', { name: '播放统计信息' })
    const officialCard = within(hud).getByRole('region', { name: '画面播放统计' })
    expect(officialCard).toHaveTextContent('60.0 fps')
    expect(officialCard).toHaveTextContent('2 / 160')

    // Close HUD, let background sampling continue updating counters, then reopen: first paint must show fresh counters, not stale ones.
    fireEvent.click(screen.getByRole('button', { name: '关闭播放统计信息' }))
    expect(screen.queryByRole('region', { name: '播放统计信息' })).toBeNull()
    frames = 190
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    frames = 220
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })

    fireEvent.click(screen.getByRole('button', { name: '播放统计信息' }))
    const reopenedCard = within(screen.getByRole('region', { name: '播放统计信息' })).getByRole('region', { name: '画面播放统计' })
    expect(reopenedCard).toHaveTextContent('2 / 220')
  })

  it('renders low-latency active and fallback badges beside local DVR buffer while hiding badges on regular streams', async () => {
    const session = makeSession()
    await act(async () => {
      await session.loadSource('official', {
        kind: 'hls',
        url: 'app://app/buffer/s/official/g1/index.m3u8',
        input: 'https://www.douyu.com/6979222',
        label: '斗鱼 6979222',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        lowLatency: true,
      })
      await session.loadSource('commentary', {
        kind: 'hls',
        url: 'app://app/buffer/s/commentary/g1/index.m3u8',
        input: 'https://live.bilibili.com/6',
        label: 'B站 6',
        loop: false,
        viaProxy: false,
        platform: 'bilibili',
      })
    })
    session.flush()
    const baseSnapshot = session.snapshot
    const snapshotSpy = vi.spyOn(session, 'snapshot', 'get').mockReturnValue({
      ...baseSnapshot,
      buffers: {
        official: { role: 'official', state: 'ready', seconds: 32.4, completeSegments: 8, lowLatency: true, lowLatencyStatus: 'active' },
        commentary: { role: 'commentary', state: 'ready', seconds: 20.0, completeSegments: 10, lowLatencyStatus: 'unsupported-input' },
      },
    })

    const { rerender } = render(
      <Harness
        session={session}
        defaultOpen
        readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
      />,
    )
    await act(async () => { await Promise.resolve() })

    const hud = screen.getByRole('region', { name: '播放统计信息' })
    const officialBadge = within(hud).getByRole('region', { name: '画面播放统计' }).querySelector('[data-metric="dvr-low-latency"]')
    expect(officialBadge).toHaveTextContent('低延迟')
    expect(officialBadge).toHaveAttribute('data-tone', 'ok')

    const commentaryBadge = within(hud).getByRole('region', { name: '解说播放统计' }).querySelector('[data-metric="dvr-low-latency"]')
    expect(commentaryBadge).toBeNull()

    // Fallback status displays amber warning badge.
    snapshotSpy.mockReturnValue({
      ...baseSnapshot,
      buffers: {
        official: { role: 'official', state: 'ready', seconds: 32.4, completeSegments: 8, lowLatencyStatus: 'fallback' },
        commentary: { role: 'commentary', state: 'ready', seconds: 20.0, completeSegments: 10, lowLatencyStatus: 'unsupported-codec' },
      },
    })
    rerender(
      <Harness
        session={session}
        defaultOpen
        readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '关闭播放统计信息' }))
      fireEvent.click(screen.getByRole('button', { name: '播放统计信息' }))
      await Promise.resolve()
    })
    const hudAfter = screen.getByRole('region', { name: '播放统计信息' })
    const fallbackBadge = within(hudAfter).getByRole('region', { name: '画面播放统计' }).querySelector('[data-metric="dvr-low-latency"]')
    expect(fallbackBadge).toHaveTextContent('已回退常规')
    expect(fallbackBadge).toHaveAttribute('data-tone', 'warn')
    expect(within(hudAfter).getByRole('region', { name: '解说播放统计' }).querySelector('[data-metric="dvr-low-latency"]')).toBeNull()
  })

  it('opens the feedback panel with sanitized live telemetry when clicking 反馈问题 inside the HUD', () => {
    const session = makeSession()
    const onOpenFeedback = vi.fn()
    render(
      <FeedbackEntryProvider onOpenFeedback={onOpenFeedback}>
        <Harness
          session={session}
          defaultOpen
          readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
        />
      </FeedbackEntryProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: '反馈问题' }))
    expect(onOpenFeedback).toHaveBeenCalledOnce()
    const arg = onOpenFeedback.mock.calls[0]![0] as { telemetrySummary?: string }
    expect(arg.telemetrySummary).toContain('Fy1Sync 播放统计摘要')
  })

  it('shows active DVR retention limit (seconds / retainSeconds) and dynamic retention tooltip on low-latency badge', async () => {
    const session = makeSession()
    await act(async () => {
      await session.loadSource('official', {
        kind: 'hls',
        url: 'app://app/buffer/s/official/g1/index.m3u8',
        input: 'https://www.huya.com/660000',
        label: '虎牙 660000',
        loop: false,
        viaProxy: false,
        platform: 'huya',
        bufferRetainSeconds: 300,
      })
    })
    session.flush()
    const baseSnapshot = session.snapshot
    vi.spyOn(session, 'snapshot', 'get').mockReturnValue({
      ...baseSnapshot,
      buffers: {
        official: {
          role: 'official', state: 'ready', seconds: 45.0, retainSeconds: 300,
          completeSegments: 20, lowLatency: true, lowLatencyStatus: 'active',
        },
        commentary: null,
      },
    })

    render(
      <Harness
        session={session}
        defaultOpen
        readDecoderRuntime={async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })}
      />,
    )
    await act(async () => { await Promise.resolve() })

    const officialCard = within(screen.getByRole('region', { name: '播放统计信息' })).getByRole('region', { name: '画面播放统计' })
    expect(officialCard.querySelector('[data-metric="dvr-buffer"]')).toHaveTextContent('45.0s / 300s · 就绪')
    expect(officialCard.querySelector('[data-metric="dvr-low-latency"]')).toHaveAttribute('title', expect.stringContaining('保留约 5 分钟本地回看'))
  })
})
