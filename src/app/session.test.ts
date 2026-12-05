/**
 * Session tests: the sync bookkeeping, against a real engine on jsdom's media stub.
 *
 * A mocked engine would let these tests assert whatever the mock was told to return,
 * which is exactly the thing that must not be trusted here — `appliedRewind` is only
 * meaningful if it reflects where the elements actually landed. So the engine is real and
 * only the element clock is fake (src/test/setup.ts), and the assertions read the
 * elements' `currentTime` where the claim is about position.
 *
 * The recognition worker and the preload are the two things jsdom cannot provide;
 * `createSampler` is injected and the danmaku tests drive `pushDanmaku`/the private
 * ingest handlers through a stub subscription.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { MediaEngine } from '../media/mediaEngine'
import { primeMediaElement } from '../test/setup'
import type { MediaDescriptor, SourceRole } from '../core/types'
import { DEFAULT_SETTINGS, type SettingsStorage } from './settings'
import { Session, roleName } from './session'

function descriptor(overrides: Partial<MediaDescriptor> = {}): MediaDescriptor {
  return {
    kind: 'progressive',
    url: 'https://example.test/official.mp4',
    input: 'https://example.test/official.mp4',
    label: '官方直播',
    loop: false,
    viaProxy: false,
    ...overrides,
  }
}

function memoryStorage(): SettingsStorage & { entries: Map<string, string> } {
  const entries = new Map<string, string>()
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
  }
}

const sessions: Session[] = []

interface Harness {
  session: Session
  engine: MediaEngine
  storage: ReturnType<typeof memoryStorage>
}

/**
 * A session with both sources loaded as 600 s VOD, playheads at 100 s.
 *
 * 100 s in means both sides have rewind head-room, so a plan is limited by what the test
 * asks for rather than by the fixture. Tests about clamping set up their own positions.
 */
async function harness(
  options: { official?: number; commentary?: number; load?: boolean } = {},
): Promise<Harness> {
  const engine = new MediaEngine()
  const storage = memoryStorage()
  // No worker in jsdom, and none of these tests exercise recognition.
  const session = new Session({ engine, storage, createSampler: () => null })
  sessions.push(session)
  if (options.load !== false) {
    await session.loadSource('official', descriptor())
    await session.loadSource('commentary', descriptor({ label: '解说直播' }))
    primeMediaElement(engine.element('official'), {
      duration: 600,
      currentTime: options.official ?? 100,
    })
    primeMediaElement(engine.element('commentary'), {
      duration: 600,
      currentTime: options.commentary ?? 100,
    })
  }
  return { session, engine, storage }
}

function timeOf(engine: MediaEngine, role: SourceRole): number {
  return engine.element(role).currentTime
}

afterEach(() => {
  while (sessions.length > 0) sessions.pop()?.dispose()
})

describe('backend playback navigation and danmaku processing', () => {
  it('serializes relative playback seeks and accounts for the actual resulting rewind', async () => {
    const h = await harness()
    const video = h.engine.element('official')
    expect(await Promise.all([h.session.seekPlayback('official', -5), h.session.seekPlayback('official', -10)])).toEqual([true, true])
    expect(h.engine.element('official')).toBe(video)
    expect(video.currentTime).toBe(85)
    expect(h.session.flush().appliedRewind.official).toBe(15)
    expect(await h.session.returnPlaybackToLive('official')).toBe(false)
    expect(h.session.flush().autoSync.authorized).toBe(false)
  })

  it('syncs a live source to a safe margin behind its buffered tail and never rewinds backwards', async () => {
    const h = await harness()
    // A live stream reports an unbounded duration and a moving seekable/buffered end.
    primeMediaElement(h.engine.element('official'), { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 150 })
    expect(await h.session.returnPlaybackToLive('official')).toBe(true)
    expect(h.engine.element('official').currentTime).toBe(217)
    // Already past the 3 s safety margin: clicking again never snaps the playhead backwards.
    primeMediaElement(h.engine.element('official'), { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 218.5 })
    expect(await h.session.returnPlaybackToLive('official')).toBe(false)
    expect(h.engine.element('official').currentTime).toBe(218.5)
    // Stepping ahead into buffered media stops at the safe live target without pushing into a stall.
    primeMediaElement(h.engine.element('official'), { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 210 })
    expect(await h.session.seekPlayback('official', 30)).toBe(true)
    expect(h.engine.element('official').currentTime).toBe(217)
  })

  it('smoothly accelerates at 1.25x for <= 4 s gaps and restores 1x once caught up', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness()
      const video = h.engine.element('official')
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 214 })
      await h.session.setPlaying(true)
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      expect(video.playbackRate).toBe(1.25)
      expect(h.session.flush().liveCatchingUp).toBe(true)
      // Simulate playback catching up to the 217 safe live target.
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 217 })
      await vi.advanceTimersByTimeAsync(100)
      expect(video.playbackRate).toBe(1)
      expect(h.session.flush().liveCatchingUp).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('finishes a 1.25x catch-up across 4 s GOP segment seals without stalling or rebounding into a 4 s lag loop', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness({ load: false })
      await h.session.loadSource('official', descriptor({ url: 'app://app/buffer/s/official/index.m3u8' }))
      const video = h.engine.element('official')
      // Set observed 4 s GOP segment duration on engine runtime (margin = 6.5 s, starve floor = 2.5 s).
      const runtime = (h.engine as unknown as { runtime: Map<SourceRole, { segmentDuration: number | null }> }).runtime.get('official')!
      runtime.segmentDuration = 4
      // Segment just sealed at 200 (safe target = 193.5). Playhead lags by 2.5 s at 191.0.
      let seekableEnd = 200
      let playhead = 191
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd, currentTime: playhead })
      expect(h.engine.getState().official.segmentDuration).toBe(4)
      await h.session.setPlaying(true)
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      expect(video.playbackRate).toBe(1.25)

      let minHeadroom = Infinity
      // Simulate 14 s of real playback in 200 ms steps, with a new 4 s segment sealing every 4 s.
      for (let elapsedMs = 200; elapsedMs <= 14_000; elapsedMs += 200) {
        playhead += 0.2 * video.playbackRate
        if (elapsedMs % 4000 === 0) seekableEnd += 4
        minHeadroom = Math.min(minHeadroom, seekableEnd - playhead)
        primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd, currentTime: playhead })
        await vi.advanceTimersByTimeAsync(200)
      }
      // Caught up cleanly to 1x, never drained buffer anywhere near 0, and stays caught up after the next seal.
      expect(video.playbackRate).toBe(1)
      expect(h.session.flush().liveCatchingUp).toBe(false)
      expect(minHeadroom).toBeGreaterThanOrEqual(2.5)
      const targetAfter = h.session.roleLiveTarget('official')!
      expect(targetAfter - video.currentTime).toBeLessThanOrEqual(0.25)
    } finally {
      vi.useRealTimers()
    }
  })

  it('brakes 1.25x catch-up back to 1x when upstream stalls before buffer drains dry', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness()
      const video = h.engine.element('official')
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 214 })
      await h.session.setPlaying(true)
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      expect(video.playbackRate).toBe(1.25)
      // Upstream fails to seal a new segment; playhead approaches the 1.5 s starve floor at 218.5.
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 218.5 })
      await vi.advanceTimersByTimeAsync(100)
      expect(video.playbackRate).toBe(1)
      expect(h.session.flush().liveCatchingUp).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('extrapolates hard-jump syncPlaybackToLive from the last segment seal timestamp across a GOP cycle', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10_000)
      const h = await harness({ load: false })
      await h.session.loadSource('official', descriptor({ url: 'app://app/buffer/s/official/index.m3u8' }))
      const video = h.engine.element('official')
      const runtime = (h.engine as unknown as { runtime: Map<SourceRole, { segmentDuration: number | null }> }).runtime.get('official')!
      runtime.segmentDuration = 4
      // Seal happens at t = 10 s with seekableEnd = 200 (safe base = 193.5, starve floor = 2.5).
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 200, currentTime: 185 })
      expect(h.session.roleLiveTarget('official')).toBeCloseTo(193.5, 2)

      // 3 s after the seal, the user clicks catch-up (gap > 4 s -> hard jump).
      vi.setSystemTime(13_000)
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 200, currentTime: 188 })
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      // Phase extrapolation advances the hard-jump landing to 196.5 (3.5 s behind tail, above 2.5 s floor).
      expect(video.currentTime).toBeCloseTo(196.5, 2)

      // 1 s later the next 4 s segment seals at 204 while playback reached 197.5 -> zero rebound lag.
      vi.setSystemTime(14_000)
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 204, currentTime: 197.5 })
      expect(h.session.roleLiveTarget('official')).toBeCloseTo(197.5, 2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents stale AutoSyncController finally blocks from clobbering 1.25x live catch-up playbackRate', async () => {
    vi.useFakeTimers()
    try {
      const engine = new MediaEngine()
      const session = new Session({
        engine,
        storage: memoryStorage(),
        createSampler: () => null,
        measureFrames: async () => ({
          samples: { official: 24, commentary: 24 },
          estimate: {
            status: 'ok',
            residualSeconds: 0.5,
            totalOffsetSeconds: 0.5,
            direction: 'official',
            rewindSeconds: 0.5,
            confidence: 0.96,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 24,
            commentaryEvents: 24,
          },
        }),
      })
      sessions.push(session)
      await session.loadSource('official', descriptor())
      await session.loadSource('commentary', descriptor({ label: '解说直播' }))
      const official = engine.element('official')
      const commentary = engine.element('commentary')
      primeMediaElement(official, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 214 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 214 })
      await session.setPlaying(true)

      let releaseAutoSleep!: () => void
      vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(
        () => new Promise<void>(resolve => { releaseAutoSleep = resolve }),
      )

      const autoRun = session.autoSync.run({ official: 0, commentary: 0 }, 'silent')
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
      expect(official.playbackRate).toBe(0.95)

      // Live catch-up starts while autoSync is mid-nudge.
      expect(await session.syncPlaybackToLive('official')).toBe(true)
      expect(official.playbackRate).toBe(1.25)

      // Stale autoSync sleep resolves and runs its finally block: must NOT reset 1.25x to 1.0x!
      releaseAutoSleep()
      await autoRun
      expect(official.playbackRate).toBe(1.25)
      expect(session.flush().liveCatchingUp).toBe(true)

      // Once caught up, live catch-up releases its claim and restores 1.0x cleanly.
      primeMediaElement(official, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 217 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 217 })
      await vi.advanceTimersByTimeAsync(100)
      expect(official.playbackRate).toBe(1)
      expect(commentary.playbackRate).toBe(1)
      expect(session.flush().liveCatchingUp).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('carries negative rewind onto the peer when a single role seeks forward past zero rewind', async () => {
    const h = await harness()
    expect(await h.session.seekPlayback('official', 10)).toBe(true)
    expect(timeOf(h.engine, 'official')).toBe(110)
    expect(timeOf(h.engine, 'commentary')).toBe(100)
    expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 10 })
    expect(h.session.flush().offsetSeconds).toBe(-10)

    // Resetting offset now brings commentary forward to rejoin official at 110.
    await h.session.resetOffset()
    expect(timeOf(h.engine, 'commentary')).toBe(110)
    expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })
  })

  it('moves both streams together on seekLinkedPlayback and syncPlaybackToLive while preserving alignment', async () => {
    const h = await harness()
    const official = h.engine.element('official')
    const commentary = h.engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 97 })
    h.session.setAutoSyncEnabled(true)
    // Hold official back 10 s to align with commentary.
    await h.session.applyOffset(10, { fromAuto: true })
    expect(official.currentTime).toBeCloseTo(187, 2)
    expect(commentary.currentTime).toBeCloseTo(97, 2)
    expect(h.session.flush().autoSync.authorized).toBe(true)

    // At the aligned live edge (commentary at 97 / 100), syncPlaybackToLive is a no-op and does NOT break alignment!
    expect(await h.session.syncPlaybackToLive('official')).toBe(false)
    expect(official.currentTime).toBeCloseTo(187, 2)
    expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)

    // Linked rewind (-15 s) moves BOTH streams back 15 s while keeping offset = 10 s and autoSync authorized.
    expect(await h.session.seekLinkedPlayback(-15)).toBe(true)
    expect(official.currentTime).toBeCloseTo(172, 2)
    expect(commentary.currentTime).toBeCloseTo(82, 2)
    expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
    expect(h.session.flush().autoSync.authorized).toBe(true)

    // Now shared lag is 15 s (> 4 s): syncPlaybackToLive jumps BOTH forward +15 s together, keeping offset = 10 s!
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(official.currentTime).toBeCloseTo(187, 2)
    expect(commentary.currentTime).toBeCloseTo(97, 2)
    expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
    expect(h.session.flush().autoSync.authorized).toBe(true)
  })

  it('smoothly accelerates both aligned streams together at 1.25x for <= 4 s shared lag and brakes both together', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness()
      const official = h.engine.element('official')
      const commentary = h.engine.element('commentary')
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 97 })
      h.session.setAutoSyncEnabled(true)
      await h.session.applyOffset(10, { fromAuto: true })
      await h.session.seekLinkedPlayback(-2.5)
      await h.session.setPlaying(true)
      expect(official.currentTime).toBeCloseTo(184.5, 2)
      expect(commentary.currentTime).toBeCloseTo(94.5, 2)

      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      expect(official.playbackRate).toBe(1.25)
      expect(commentary.playbackRate).toBe(1.25)
      expect(h.session.flush().liveCatchingUp).toBe(true)

      // Commentary reaches its 97 safe target; both streams restore 1x together with offset still 10 s.
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 187 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 97 })
      await vi.advanceTimersByTimeAsync(100)
      expect(official.playbackRate).toBe(1)
      expect(commentary.playbackRate).toBe(1)
      expect(h.session.flush().liveCatchingUp).toBe(false)
      expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
      expect(h.session.flush().autoSync.authorized).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('catches up commentary (and both lagging roles) to their own live edges when unaligned', async () => {
    const h = await harness()
    const official = h.engine.element('official')
    const commentary = h.engine.element('commentary')

    // Case 1: unaligned, mainRole (official) is at safe live target (197) while commentary lagged 45 s behind.
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 102 })
    expect(h.session.isPairAligned()).toBe(false)
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(official.currentTime).toBeCloseTo(197, 2)
    expect(commentary.currentTime).toBeCloseTo(147, 2)
    expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })

    // Case 2: unaligned, both streams lag behind their safe live targets (mixed 2.5 s and 30 s).
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 220, currentTime: 214.5 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 180, currentTime: 147 })
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(official.currentTime).toBeCloseTo(217, 2)
    expect(commentary.currentTime).toBeCloseTo(177, 2)
    expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })

    // Case 3: both already at safe live target -> no-op.
    expect(await h.session.syncPlaybackToLive('official')).toBe(false)
  })

  it('smoothly catches up both unaligned live streams independently at 1.25x within 4 s', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness()
      const official = h.engine.element('official')
      const commentary = h.engine.element('commentary')
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 195.5 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 144 })
      await h.session.setPlaying(true)

      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      expect(official.playbackRate).toBe(1.25)
      expect(commentary.playbackRate).toBe(1.25)
      expect(h.session.flush().liveCatchingUp).toBe(true)

      // Official reaches its safe live target (197) first and drops back to 1x while commentary keeps catching up.
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 145.3 })
      await vi.advanceTimersByTimeAsync(100)
      expect(official.playbackRate).toBe(1)
      expect(commentary.playbackRate).toBe(1.25)
      expect(h.session.flush().liveCatchingUp).toBe(true)

      // Commentary reaches its safe live target (147) next and completes live catch-up.
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 147 })
      await vi.advanceTimersByTimeAsync(100)
      expect(commentary.playbackRate).toBe(1)
      expect(h.session.flush().liveCatchingUp).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps independent smooth catch-up independent on immediate click even after one side with symmetric rewind finishes first', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness()
      const official = h.engine.element('official')
      const commentary = h.engine.element('commentary')
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 147 })
      // Both rewound equally (2 s each -> net offset = 0, unaligned).
      await h.session.seekPlayback('official', -2)
      await h.session.seekPlayback('commentary', -2)
      expect(h.session.flush().appliedRewind).toEqual({ official: 2, commentary: 2 })
      expect(h.session.isPairAligned()).toBe(false)

      await h.session.setPlaying(true)
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      expect(official.playbackRate).toBe(1.25)
      expect(commentary.playbackRate).toBe(1.25)

      // Official reaches safe live target first while commentary is still behind.
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 145.3 })
      await vi.advanceTimersByTimeAsync(100)
      expect(official.playbackRate).toBe(1)
      expect(commentary.playbackRate).toBe(1.25)
      expect(h.session.isPairAligned()).toBe(false)

      // Clicking 同步中 1.25× immediately jumps commentary to its safe live target instead of aborting as aligned.
      expect(await h.session.syncPlaybackToLive('official', { immediate: true })).toBe(true)
      expect(commentary.currentTime).toBeCloseTo(147, 2)
      expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })
      expect(h.session.flush().liveCatchingUp).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let a cancelled autoSync cleanup clobber an active 1.25x live catch-up rate', async () => {
    let releaseMeasure!: () => void
    const engine = new MediaEngine()
    const session = new Session({
      engine,
      storage: memoryStorage(),
      measureFrames: () => new Promise(resolve => {
        releaseMeasure = () => resolve({ samples: { official: 0, commentary: 0 }, reason: 'cancelled', message: '画面匹配已取消' })
      }),
    })
    sessions.push(session)
    await session.loadSource('official', descriptor())
    await session.loadSource('commentary', descriptor({ label: '解说直播' }))
    const official = engine.element('official')
    const commentary = engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 195 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 147 })
    await session.setPlaying(true)

    const running = session.syncNow()
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(await session.syncPlaybackToLive('official')).toBe(true)
    expect(official.playbackRate).toBe(1.25)

    // Now the cancelled autoSync finishes its finally block; official must remain at 1.25x.
    releaseMeasure()
    await running
    expect(official.playbackRate).toBe(1.25)
    expect(session.flush().liveCatchingUp).toBe(true)
  })

  it('syncs a lagging live commentary stream even when mainRole (official) is VOD, unless already aligned', async () => {
    const h = await harness()
    const commentary = h.engine.element('commentary')
    // Official stays VOD (duration 600); commentary is live and 35 s behind (unaligned).
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 112 })
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(commentary.currentTime).toBeCloseTo(147, 2)

    // Once aligned (VOD + live carrying an active offset), syncPlaybackToLive must NOT jump commentary and break alignment.
    await h.session.applyOffset(10)
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 180, currentTime: 147 })
    expect(await h.session.syncPlaybackToLive('official')).toBe(false)
    expect(commentary.currentTime).toBeCloseTo(147, 2)
    expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
  })

  it('preserves completed role rewind reset on pause and does not clear rewind on mid-gap buffer starvation', async () => {
    vi.useFakeTimers()
    try {
      const h = await harness()
      const official = h.engine.element('official')
      const commentary = h.engine.element('commentary')
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 147 })
      await h.session.seekPlayback('official', -2)
      await h.session.seekPlayback('commentary', -3)
      // Align net offset back to 0 by matching rewinds at {2, 2}:
      await h.session.seekPlayback('commentary', 1)
      expect(h.session.flush().appliedRewind).toEqual({ official: 2, commentary: 2 })
      await h.session.setPlaying(true)
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)

      // Official finishes catching up; commentary starves mid-gap (bufferedEnd = 146.1 while safe live target = 147 -> gap = 2.0 s).
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      Object.defineProperty(commentary, 'buffered', {
        configurable: true,
        get: () => ({ length: 1, start: () => 0, end: () => 146.1 }) as unknown as TimeRanges,
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(h.session.flush().liveCatchingUp).toBe(false)
      // Official reached safe live target -> cleared to 0; commentary starved 2 s short -> keeps its rewind!
      expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 2 })

      // Also test pause mid-catchup after one side finishes: completed side's rewind is still cleared!
      const h2 = await harness()
      const official2 = h2.engine.element('official')
      const commentary2 = h2.engine.element('commentary')
      primeMediaElement(official2, { duration: Infinity, seekableStart: 0, seekableEnd: 210, currentTime: 207 })
      primeMediaElement(commentary2, { duration: Infinity, seekableStart: 0, seekableEnd: 160, currentTime: 157 })
      await h2.session.seekPlayback('official', -2)
      await h2.session.seekPlayback('commentary', -2)
      expect(h2.session.flush().appliedRewind).toEqual({ official: 2, commentary: 2 })
      await h2.session.setPlaying(true)
      expect(await h2.session.syncPlaybackToLive('official')).toBe(true)
      primeMediaElement(official2, { duration: Infinity, seekableStart: 0, seekableEnd: 210, currentTime: 207 })
      await vi.advanceTimersByTimeAsync(100)
      await h2.session.setPlaying(false)
      expect(h2.session.flush().appliedRewind).toEqual({ official: 0, commentary: 2 })

      // If HLS seekable transiently empties during smooth catch-up (roleLiveTarget returns null),
      // the role must NOT be treated as completed or have its rewind cleared.
      const h3 = await harness()
      const official3 = h3.engine.element('official')
      const commentary3 = h3.engine.element('commentary')
      primeMediaElement(official3, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
      primeMediaElement(commentary3, { duration: Infinity, seekableStart: 0, seekableEnd: 150, currentTime: 147 })
      await h3.session.seekPlayback('official', -2)
      await h3.session.seekPlayback('commentary', -2)
      await h3.session.setPlaying(true)
      expect(await h3.session.syncPlaybackToLive('official')).toBe(true)
      // Empty official's seekable range transiently while playing.
      Object.defineProperty(official3, 'seekable', {
        configurable: true,
        get: () => ({ length: 0, start: () => 0, end: () => 0 }) as unknown as TimeRanges,
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(official3.playbackRate).toBe(1)
      await h3.session.setPlaying(false)
      expect(h3.session.flush().appliedRewind).toEqual({ official: 2, commentary: 2 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('moves only the picked side to a time-line point and counts the move in the offset', async () => {
    const h = await harness()
    expect(await h.session.seekPlaybackTo('official', 70)).toBe(true)
    expect(timeOf(h.engine, 'official')).toBe(70)
    expect(timeOf(h.engine, 'commentary')).toBe(100)
    expect(h.session.flush().appliedRewind).toEqual({ official: 30, commentary: 0 })
    expect(h.session.flush().autoSync.authorized).toBe(false)
    // Dragging back to where it was takes the rewind away again.
    expect(await h.session.seekPlaybackTo('official', 100)).toBe(true)
    expect(h.session.flush().appliedRewind.official).toBe(0)
    expect(await h.session.seekPlaybackTo('official', Number.NaN)).toBe(false)
  })

  it('applies media-time duplicate merging without changing the original message text', async () => {
    const h = await harness()
    h.session.configureDanmakuProcessing({ duplicateMode: 'combo', filterSuspectedBots: true })
    h.session.pushDanmaku({ text: 'same', user: 'one', color: '#fff', dms: 1 })
    h.session.pushDanmaku({ text: 'same', user: 'two', color: '#fff', dms: 1 })
    h.session.pushDanmaku({ text: 'suspected', user: 'three', color: '#fff' })
    const released = h.session.drainDanmaku()
    expect(released).toHaveLength(1)
    expect(released[0]).toMatchObject({ text: 'same', duplicateCount: 2 })
    h.session.pushDanmaku({ text: 'same', user: 'four', color: '#fff', dms: 1 })
    expect(h.session.drainDanmaku()).toHaveLength(0)
    expect(h.session.chatHistory()[0]).toMatchObject({ text: 'same', duplicateCount: 3 })
  })
})

describe('Session snapshot', () => {
  it('starts from stored settings', async () => {
    const engine = new MediaEngine()
    const storage = memoryStorage()
    storage.setItem(
      'stream-sync.settings.v1',
      JSON.stringify({ smallStepSeconds: 0.25, sidebarVisible: false, profileId: 'cs2/iem' }),
    )
    const session = new Session({ engine, storage, createSampler: () => null })
    sessions.push(session)
    expect(session.settings.smallStepSeconds).toBe(0.25)
    expect(session.settings.sidebarVisible).toBe(false)
    expect(session.settings).not.toHaveProperty('profileId')
    expect(session.settings.recognitionMode).toBe('frame-hash')
    expect(session.profileFor('official')).toBeNull()
    expect(session.profileFor('commentary')).toBeNull()
  })

  it('replaces the snapshot object on change so React sees a new reference', async () => {
    const { session } = await harness()
    const before = session.snapshot
    session.swapRoles()
    const after = session.flush()
    expect(after).not.toBe(before)
    expect(after.mainRole).toBe('commentary')
  })

  it('coalesces notifications into one microtask', async () => {
    const { session } = await harness()
    const listener = vi.fn()
    session.subscribe(listener)
    session.swapRoles()
    session.swapRoles()
    session.notice('info', 'x')
    expect(listener).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('stops notifying after unsubscribe', async () => {
    const { session } = await harness()
    const listener = vi.fn()
    const off = session.subscribe(listener)
    off()
    session.swapRoles()
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('Session offset bookkeeping', () => {
  it('keeps the requested value within the same manual range as the applied plan', async () => {
    const { session, engine } = await harness()
    const plan = await session.applyOffset(65)
    expect(plan).toMatchObject({ requestedOffset: 60, effectiveOffset: 60, limited: false })
    expect(timeOf(engine, 'official')).toBe(40)
    expect(session.flush()).toMatchObject({ requestedOffsetSeconds: 60, offsetSeconds: 60 })
    await session.nudgeOffset(5)
    expect(session.flush()).toMatchObject({ requestedOffsetSeconds: 60, offsetSeconds: 60 })
  })

  it('rewinds the official source for a positive offset', async () => {
    const { session, engine } = await harness()
    await session.applyOffset(4)
    // A positive offset means the official side is shown 4 s in the past.
    expect(timeOf(engine, 'official')).toBeCloseTo(96, 3)
    expect(timeOf(engine, 'commentary')).toBeCloseTo(100, 3)
    expect(session.snapshot.appliedRewind).toEqual({ official: 4, commentary: 0 })
    expect(session.snapshot.offsetSeconds).toBeCloseTo(4, 3)
  })

  it('rewinds the commentary source for a negative offset', async () => {
    const { session, engine } = await harness()
    await session.applyOffset(-3)
    expect(timeOf(engine, 'official')).toBeCloseTo(100, 3)
    expect(timeOf(engine, 'commentary')).toBeCloseTo(97, 3)
    expect(session.snapshot.appliedRewind).toEqual({ official: 0, commentary: 3 })
    expect(session.snapshot.offsetSeconds).toBeCloseTo(-3, 3)
  })

  it('moves incrementally rather than re-seeking from scratch', async () => {
    const { session, engine } = await harness()
    await session.applyOffset(4)
    await session.applyOffset(6)
    // 2 s further back from 96, not 6 s back from wherever it is now.
    expect(timeOf(engine, 'official')).toBeCloseTo(94, 3)
    expect(session.snapshot.appliedRewind.official).toBeCloseTo(6, 3)
  })

  it('crosses zero by unwinding one side before rewinding the other', async () => {
    const { session, engine } = await harness()
    await session.applyOffset(5)
    expect(session.snapshot.appliedRewind).toEqual({ official: 5, commentary: 0 })
    await session.applyOffset(-2)
    // Only one side is ever rewound: the official side must return to 100 first.
    expect(timeOf(engine, 'official')).toBeCloseTo(100, 3)
    expect(timeOf(engine, 'commentary')).toBeCloseTo(98, 3)
    expect(session.snapshot.appliedRewind).toEqual({ official: 0, commentary: 2 })
  })

  it('keeps 目标 and 实际 apart when the buffer cannot absorb the request', async () => {
    // 3 s in, so a 30 s rewind has nowhere to go.
    const { session, engine } = await harness({ official: 3, commentary: 3 })
    await session.applyOffset(30)
    expect(session.snapshot.requestedOffsetSeconds).toBe(30)
    expect(session.snapshot.offsetSeconds).toBeLessThan(30)
    expect(timeOf(engine, 'official')).toBeGreaterThanOrEqual(0)
    expect(session.snapshot.lastPlan?.limitReason).toBe('buffer-limit')
    // And it says so, rather than showing an alignment it did not reach.
    expect(session.snapshot.notices.some((notice) => notice.kind === 'warn')).toBe(true)
  })

  it('nudges from the requested offset, not the achieved one', async () => {
    const { session } = await harness({ official: 3, commentary: 3 })
    await session.applyOffset(30)
    const clamped = session.snapshot.offsetSeconds
    await session.nudgeOffset(0.5)
    // Nudging from 实际 would silently discard the part of the request that is waiting
    // for more buffer.
    expect(session.snapshot.requestedOffsetSeconds).toBeCloseTo(30.5, 3)
    expect(clamped).toBeLessThan(30)
  })

  it('resets both sides to zero rewind', async () => {
    const { session, engine } = await harness()
    await session.applyOffset(-4)
    await session.resetOffset()
    expect(session.snapshot.appliedRewind).toEqual({ official: 0, commentary: 0 })
    expect(session.snapshot.offsetSeconds).toBeCloseTo(0, 3)
    expect(timeOf(engine, 'commentary')).toBeCloseTo(100, 3)
  })

  it('clears the applied rewind for a source that is replaced', async () => {
    const { session, engine } = await harness()
    await session.applyOffset(5)
    expect(session.snapshot.appliedRewind.official).toBe(5)

    await session.loadSource('official', descriptor({ url: 'https://example.test/other.mp4' }))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 40 })
    // The new source starts at its own position, so the old rewind applies to nothing.
    expect(session.snapshot.appliedRewind.official).toBe(0)
    expect(session.snapshot.requestedOffsetSeconds).toBe(0)
  })

  it('clears the applied rewind for a source that is unloaded', async () => {
    const { session } = await harness()
    await session.applyOffset(-5)
    session.unloadSource('commentary')
    expect(session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })
  })

  it('revokes the scheduler authorization on manual input', async () => {
    const { session } = await harness()
    session.setAutoSyncEnabled(true)
    expect(session.flush().autoSync.authorized).toBe(true)
    await session.applyOffset(2)
    // A human moved the slider; a scheduled run must not quietly overwrite that.
    expect(session.flush().autoSync.authorized).toBe(false)
  })

  it('does not revoke authorization for a run of its own', async () => {
    const { session } = await harness()
    session.setAutoSyncEnabled(true)
    await session.applyOffset(2, { fromAuto: true })
    expect(session.flush().autoSync.authorized).toBe(true)
  })
})

describe('Session audio', () => {
  it('treats a volume of zero as a mute and remembers it', async () => {
    const { session, engine } = await harness()
    session.setVolume('commentary', 0)
    expect(engine.element('commentary').muted).toBe(true)
    expect(session.settings.muted.commentary).toBe(true)
    // Storage has to agree, or a reload would bring the sound back.
    expect(session.settings.volume.commentary).toBe(0)
  })

  it('unmutes when the volume is raised', async () => {
    const { session, engine } = await harness()
    session.setVolume('official', 0)
    session.setVolume('official', 0.6)
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('official').volume).toBeCloseTo(0.6, 3)
  })

  it('pushes stored volumes into a newly loaded source', async () => {
    const engine = new MediaEngine()
    const storage = memoryStorage()
    storage.setItem(
      'stream-sync.settings.v1',
      JSON.stringify({ volume: { official: 0.25, commentary: 0.75 }, muted: { official: false } }),
    )
    const session = new Session({ engine, storage, createSampler: () => null })
    sessions.push(session)
    await session.loadSource('official', descriptor())
    expect(engine.element('official').volume).toBeCloseTo(0.25, 3)
  })

  it('toggles single-stream mute while preserving remembered low volume across unload/reload and recovering from zero', async () => {
    const { session, engine, storage } = await harness()
    // Default official starts muted at 0; unmuting restores a usable 0.6 level.
    session.toggleMute('official')
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('official').volume).toBeCloseTo(0.6, 3)
    expect(session.settings.muted.official).toBe(false)
    expect(session.settings.volume.official).toBeCloseTo(0.6, 3)
    expect(engine.element('commentary').muted).toBe(false)

    // Muting keeps the remembered volume (including 5% low volume) across unload/reload.
    session.setVolume('official', 0.05)
    session.toggleMute('official')
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('official').volume).toBeCloseTo(0.05, 3)
    session.unloadSource('official')
    await session.loadSource('official', descriptor())
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('official').volume).toBeCloseTo(0.05, 3)
    session.toggleMute('official')
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('official').volume).toBeCloseTo(0.05, 3)

    const reloadedEngine = new MediaEngine()
    const reloaded = new Session({ engine: reloadedEngine, storage, createSampler: () => null })
    sessions.push(reloaded)
    expect(reloadedEngine.element('official').muted).toBe(false)
    expect(reloadedEngine.element('official').volume).toBeCloseTo(0.05, 3)
  })

  it('keeps transient cast mute active during audio shortcuts and restores latest persisted state on release', async () => {
    const { session, engine } = await harness()
    session.setVolume('commentary', 0.85)
    // Simulate LAN cast muting local output without overwriting persisted settings.
    session.setTransientMute('official', true)
    session.setTransientMute('commentary', true)
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('commentary').muted).toBe(true)

    // Toggling commentary twice computes from persisted state without clearing transient mute.
    session.toggleMute('commentary')
    expect(session.settings.muted.commentary).toBe(true)
    expect(session.settings.volume.commentary).toBeCloseTo(0.85, 3)
    expect(engine.element('commentary').muted).toBe(true)
    expect(engine.element('official').muted).toBe(true)

    session.toggleMute('commentary')
    expect(session.settings.muted.commentary).toBe(false)
    expect(session.settings.volume.commentary).toBeCloseTo(0.85, 3)
    expect(engine.element('commentary').muted).toBe(true)
    expect(engine.element('official').muted).toBe(true)

    // Toggling official and switching solo audio both update persisted state while keeping PC silent.
    session.toggleMute('official')
    expect(session.settings.muted.official).toBe(false)
    expect(session.settings.volume.official).toBeCloseTo(0.6, 3)
    expect(engine.element('official').muted).toBe(true)

    expect(session.switchAudioRole()).toBe('official')
    expect(session.settings.audioRole).toBe('official')
    expect(session.settings.muted).toEqual({ official: false, commentary: true })
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('commentary').muted).toBe(true)

    session.setVolume('official', 0.35)
    expect(session.settings.volume.official).toBeCloseTo(0.35, 3)
    expect(engine.element('official').muted).toBe(true)

    // Stopping cast / releasing transient mute applies the latest persisted audio state.
    session.setTransientMute('official', null)
    session.setTransientMute('commentary', null)
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('official').volume).toBeCloseTo(0.35, 3)
    expect(engine.element('commentary').muted).toBe(true)
    expect(engine.element('commentary').volume).toBeCloseTo(0.85, 3)
  })

  it('switches which stream is soloed across single, dual-audible and all-muted states when both streams are loaded', async () => {
    const { session, engine } = await harness()
    // Default: commentary audible (1), official muted (0) -> solo official at 0.6.
    expect(session.switchAudioRole()).toBe('official')
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('official').volume).toBeCloseTo(0.6, 3)
    expect(engine.element('commentary').muted).toBe(true)
    expect(engine.element('commentary').volume).toBeCloseTo(1, 3)
    expect(session.settings.audioRole).toBe('official')

    // Flipping again solos commentary and preserves official's volume.
    session.setVolume('official', 0.45)
    expect(session.switchAudioRole()).toBe('commentary')
    expect(engine.element('commentary').muted).toBe(false)
    expect(engine.element('commentary').volume).toBeCloseTo(1, 3)
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('official').volume).toBeCloseTo(0.45, 3)
    expect(session.settings.audioRole).toBe('commentary')

    // When both are audible, switching solos the opposite side of audioRole and keeps alternating.
    session.toggleMute('official')
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('commentary').muted).toBe(false)
    expect(session.switchAudioRole()).toBe('official')
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('commentary').muted).toBe(true)

    // When both are persistently muted, switching solos the opposite side of audioRole.
    session.toggleMute('official')
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('commentary').muted).toBe(true)
    expect(session.switchAudioRole()).toBe('commentary')
    expect(engine.element('commentary').muted).toBe(false)
    expect(engine.element('official').muted).toBe(true)
  })

  it('refuses to switch audio role when fewer than two playable sources are loaded', async () => {
    // Zero sources loaded -> no-op.
    const emptyHarness = await harness({ load: false })
    const initialPersisted = emptyHarness.storage.entries.get('stream-sync.settings.v1')
    expect(emptyHarness.session.switchAudioRole()).toBeNull()
    expect(emptyHarness.engine.element('commentary').muted).toBe(false)
    expect(emptyHarness.engine.element('official').muted).toBe(true)
    expect(emptyHarness.storage.entries.get('stream-sync.settings.v1')).toBe(initialPersisted)

    // Unloading official after dual playback must not switch to the empty slot or mute commentary.
    const { session, engine, storage } = await harness()
    session.setVolume('official', 0.5)
    session.setMuted('official', true)
    session.unloadSource('official')
    const savedBefore = storage.entries.get('stream-sync.settings.v1')
    expect(session.switchAudioRole()).toBeNull()
    expect(engine.element('commentary').muted).toBe(false)
    expect(engine.element('commentary').volume).toBeCloseTo(1, 3)
    expect(engine.element('official').muted).toBe(true)
    expect(session.settings.muted).toEqual({ official: true, commentary: false })
    expect(session.settings.audioRole).toBe('commentary')
    expect(storage.entries.get('stream-sync.settings.v1')).toBe(savedBefore)

    // A slot that is still loading (not ready yet) must not be switched to or silence commentary.
    const loadingHarness = await harness({ load: false })
    await loadingHarness.session.loadSource('commentary', descriptor({ label: '解说直播' }))
    primeMediaElement(loadingHarness.engine.element('commentary'), { duration: 600, currentTime: 100 })
    await loadingHarness.session.loadSource('official', descriptor({ url: 'https://example.test/loading.mp4' }))
    const loadingSavedBefore = loadingHarness.storage.entries.get('stream-sync.settings.v1')
    expect(loadingHarness.engine.getState().official.status).toBe('loading')
    expect(loadingHarness.engine.getState().commentary.status).toBe('ready')
    expect(loadingHarness.session.switchAudioRole()).toBeNull()
    expect(loadingHarness.engine.element('commentary').muted).toBe(false)
    expect(loadingHarness.session.settings.muted).toEqual({ official: true, commentary: false })
    expect(loadingHarness.storage.entries.get('stream-sync.settings.v1')).toBe(loadingSavedBefore)

    // A real <video> error event driving official into 'error' must also reject switchAudioRole().
    const officialVideo = loadingHarness.engine.element('official')
    Object.defineProperty(officialVideo, 'error', {
      configurable: true,
      value: { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' },
    })
    officialVideo.dispatchEvent(new Event('error'))
    expect(loadingHarness.engine.getState().official.status).toBe('error')
    expect(loadingHarness.session.switchAudioRole()).toBeNull()
    expect(loadingHarness.engine.element('commentary').muted).toBe(false)
    expect(loadingHarness.session.settings.muted).toEqual({ official: true, commentary: false })
    expect(loadingHarness.storage.entries.get('stream-sync.settings.v1')).toBe(loadingSavedBefore)
  })

  it('tracks pipAudioOwner as pending until boot settles, ignores malformed pushes without audioOwner, and rejects out-of-order boot responses', async () => {
    const pipReplies: Array<(value: unknown) => void> = []
    const featureSubscribers = new Set<(event: { topic: string; data: unknown }) => void>()
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn((method: string) => {
        if (method === 'getEnhancedPip') {
          return new Promise(resolve => { pipReplies.push(resolve) })
        }
        return Promise.resolve({ ok: true, value: {} })
      }),
      subscribeDanmaku: () => () => {},
      subscribeFeatures: (listener: (event: { topic: string; data: unknown }) => void) => {
        featureSubscribers.add(listener)
        return () => { featureSubscribers.delete(listener) }
      },
    })
    try {
      const { session } = await harness({ load: false })
      expect(session.pipAudioOwner).toBe('pending')

      void session.boot()
      void session.boot()
      expect(pipReplies).toHaveLength(2)

      // Newer boot response resolves first as 'pip'; stale earlier response resolving 'main' is ignored.
      pipReplies[1]!({ ok: true, value: { phase: 'ready', audioOwner: 'pip', options: { lowPower: false } } })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(session.pipAudioOwner).toBe('pip')

      pipReplies[0]!({ ok: true, value: { phase: 'closed', audioOwner: 'main', options: { lowPower: false } } })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(session.pipAudioOwner).toBe('pip')

      // A malformed pip push missing audioOwner must NOT bump revision or leave pending stuck when boot resolves.
      const pendingBoot = await harness({ load: false })
      expect(pendingBoot.session.pipAudioOwner).toBe('pending')
      void pendingBoot.session.boot()
      for (const listener of featureSubscribers) {
        listener({ topic: 'pip', data: { phase: 'ready', options: { lowPower: false } } })
      }
      expect(pendingBoot.session.pipAudioOwner).toBe('pending')
      pipReplies[2]!({ ok: true, value: { phase: 'ready', audioOwner: 'pip', options: { lowPower: false } } })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(pendingBoot.session.pipAudioOwner).toBe('pip')

      // A failed getEnhancedPip on a fresh session settles 'pending' back to 'main'.
      const fresh = await harness({ load: false })
      expect(fresh.session.pipAudioOwner).toBe('pending')
      void fresh.session.boot()
      pipReplies[3]!({ ok: false, code: 'unavailable', message: 'unavailable' })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(fresh.session.pipAudioOwner).toBe('main')

      // Interleaved raw-phase ordering: opening/main -> ready (missing audioOwner) -> stale opening/main query reply discarded -> stays 'pending'!
      const interleaved = await harness({ load: false })
      void interleaved.session.boot()
      for (const listener of featureSubscribers) {
        listener({ topic: 'pip', data: { phase: 'opening', audioOwner: 'main', options: { lowPower: false } } })
      }
      expect(interleaved.session.pipAudioOwner).toBe('main')
      for (const listener of featureSubscribers) {
        listener({ topic: 'pip', data: { phase: 'ready', options: { lowPower: false } } })
      }
      // Post-merge invariant forces 'pending' because audioOwner came from 'opening', not 'ready'.
      expect(interleaved.session.pipAudioOwner).toBe('pending')
      // Stale query reply with mismatched raw phase ('opening' vs live 'ready') is discarded wholesale.
      pipReplies[4]!({ ok: true, value: { phase: 'opening', audioOwner: 'main', options: { lowPower: false } } })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(interleaved.session.pipAudioOwner).toBe('pending')

      // Failed getEnhancedPip when live phase is ALREADY 'ready' must NOT fall back 'pending' to 'main'.
      const readyFail = await harness({ load: false })
      void readyFail.session.boot()
      for (const listener of featureSubscribers) {
        listener({ topic: 'pip', data: { phase: 'ready', options: { lowPower: false } } })
      }
      expect(readyFail.session.pipAudioOwner).toBe('pending')
      pipReplies[5]!({ ok: false, code: 'unavailable', message: 'unavailable' })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(readyFail.session.pipAudioOwner).toBe('pending')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('Session playback', () => {
  it('reports paused when a source refuses to start', async () => {
    const { session, engine } = await harness()
    // An autoplay refusal leaves the element paused; claiming "playing" would leave the
    // button in a state the user cannot correct.
    vi.spyOn(engine.element('official'), 'play').mockRejectedValue(new Error('NotAllowedError'))
    await session.setPlaying(true)
    expect(session.snapshot.playing).toBe(false)
  })

  it('toggles from whatever it currently reports', async () => {
    const { session } = await harness()
    await session.setPlaying(true)
    expect(session.snapshot.playing).toBe(true)
    await session.togglePlaying()
    expect(session.snapshot.playing).toBe(false)
  })
})

describe('Session notices', () => {
  it('keeps the newest and drops the oldest', async () => {
    const { session } = await harness({ load: false })
    for (let index = 0; index < 10; index += 1) session.notice('info', `n${index}`)
    const { notices } = session.flush()
    expect(notices).toHaveLength(6)
    expect(notices[0]?.text).toBe('n9')
  })

  it('dismisses by id', async () => {
    const { session } = await harness({ load: false })
    session.notice('warn', 'keep')
    session.notice('warn', 'drop')
    const target = session.flush().notices[0]
    session.dismissNotice(target!.id)
    expect(session.flush().notices.map((notice) => notice.text)).toEqual(['keep'])
  })
})

describe('roleName', () => {
  it('names both roles for the notice strip', () => {
    expect(roleName('official')).toBe('画面')
    expect(roleName('commentary')).toBe('解说')
  })
})

describe('Session settings writes', () => {
  it('persists through storage', async () => {
    const { session, storage } = await harness({ load: false })
    session.updateSettings({ sidebarVisible: false })
    expect(JSON.parse(storage.entries.get('stream-sync.settings.v1')!)).toMatchObject({
      sidebarVisible: false,
    })
  })

  it('recompiles the danmaku filter only when the filter changes', async () => {
    const { session } = await harness({ load: false })
    session.updateDanmakuSettings({ filter: { ...DEFAULT_SETTINGS.danmaku.filter, blockedPatterns: ['('] } })
    // An unbalanced group is a user typo, reported once here rather than per message.
    expect(session.invalidPatterns).toHaveLength(1)
  })
})


it('updates the displayed danmaku room to the final main-process identity and ignores stale subscription events', async () => {
  const { apiClient } = await import('./apiClient')
  const listeners: Array<(event: { event: string; data: unknown }) => void> = []
  const subscribe = vi.spyOn(apiClient, 'subscribeDanmaku').mockImplementation((_room, listener) => { listeners.push(listener); return () => {} })
  const session = new Session({ createSampler: () => null }); sessions.push(session)
  session.connectDanmaku('6657')
  listeners[0]!({ event: 'state', data: { state: 'connecting', room: '6979222' } })
  expect(session.flush().danmaku.room).toBe('6979222')
  session.connectDanmaku('1234')
  listeners[0]!({ event: 'state', data: { state: 'connected', room: '6979222' } })
  expect(session.flush().danmaku.room).toBe('1234')
  listeners[1]!({ event: 'state', data: { state: 'connected', room: '5678' } })
  expect(session.flush().danmaku).toMatchObject({ room: '5678', connected: true })
  subscribe.mockRestore()
})

describe('a loaded source that never shows a picture', () => {
  it('is reported once the picture has had time to appear, and not when it did', async () => {
    vi.useFakeTimers()
    try {
      const engine = new MediaEngine()
      const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null })
      sessions.push(session)
      const callbacks: (() => void)[] = []
      for (const role of ['official', 'commentary'] as const) {
        Object.defineProperty(engine.element(role), 'requestVideoFrameCallback', {
          configurable: true, value: (callback: () => void) => { callbacks.push(callback); return callbacks.length },
        })
      }
      await session.loadSource('official', descriptor())
      await session.loadSource('commentary', descriptor({ label: '解说直播' }))
      primeMediaElement(engine.element('official'), { duration: 600, currentTime: 0 })
      primeMediaElement(engine.element('commentary'), { duration: 600, currentTime: 0 })
      await session.setPlaying(true)
      // 解说 presents a frame; 画面 never does.
      callbacks[1]!()
      await vi.advanceTimersByTimeAsync(14_000)
      expect(session.snapshot.notices.some((notice) => notice.text.includes('暂未出画面'))).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      const warned = session.snapshot.notices.filter((notice) => notice.text.includes('暂未出画面'))
      expect(warned.map((notice) => notice.text)).toEqual([`${roleName('official')}暂未出画面，请重新载入`])
    } finally {
      vi.useRealTimers()
    }
  })
})
