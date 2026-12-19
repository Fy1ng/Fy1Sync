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

  it('immediately jumps to the safe live target even for small <= 4 s gaps and keeps playbackRate at 1x', async () => {
    const h = await harness()
    const video = h.engine.element('official')
    primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 220, currentTime: 214 })
    await h.session.setPlaying(true)
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(video.currentTime).toBeCloseTo(217, 2)
    expect(video.playbackRate).toBe(1)
    expect(h.session.flush().liveDriftCatchingUp).toBe(false)
  })

  it('extrapolates immediate syncPlaybackToLive from the last segment seal timestamp across a GOP cycle', async () => {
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

      // 3 s after the seal, the user clicks 追新.
      vi.setSystemTime(13_000)
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 200, currentTime: 188 })
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      // Phase extrapolation advances the jump landing to 196.5 (3.5 s behind tail, above 2.5 s floor).
      expect(video.currentTime).toBeCloseTo(196.5, 2)

      // 1 s later the next 4 s segment seals at 204 while playback reached 197.5 -> zero rebound lag.
      vi.setSystemTime(14_000)
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd: 204, currentTime: 197.5 })
      expect(h.session.roleLiveTarget('official')).toBeCloseTo(197.5, 2)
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

  it('moves both streams together on seekLinkedPlayback and immediate syncPlaybackToLive while preserving alignment', async () => {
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

    // Linked rewind (-2.5 s) moves BOTH streams back 2.5 s while keeping offset = 10 s and autoSync authorized.
    expect(await h.session.seekLinkedPlayback(-2.5)).toBe(true)
    expect(official.currentTime).toBeCloseTo(184.5, 2)
    expect(commentary.currentTime).toBeCloseTo(94.5, 2)
    expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
    expect(h.session.flush().autoSync.authorized).toBe(true)

    // Even for a 2.5 s shared gap, clicking 追新 immediately jumps BOTH forward together, preserving offset & authorization!
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(official.currentTime).toBeCloseTo(187, 2)
    expect(commentary.currentTime).toBeCloseTo(97, 2)
    expect(official.playbackRate).toBe(1)
    expect(commentary.playbackRate).toBe(1)
    expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
    expect(h.session.flush().autoSync.authorized).toBe(true)
  })

  it('triggers silent micro-recalibration if aligned immediate live jump introduces > 0.15 s keyframe landing drift', async () => {
    const engine = new MediaEngine()
    const measureFrames = vi.fn().mockResolvedValue({
      samples: { official: 24, commentary: 24 },
      estimate: {
        status: 'ok',
        residualSeconds: 0,
        totalOffsetSeconds: 10,
        direction: 'official',
        rewindSeconds: 10,
        confidence: 0.96,
        officialAnchorSpread: 0.01,
        commentaryAnchorSpread: 0.01,
        officialEvents: 24,
        commentaryEvents: 24,
      },
    })
    const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null, measureFrames })
    sessions.push(session)
    await session.loadSource('official', descriptor())
    await session.loadSource('commentary', descriptor({ label: '解说直播' }))
    const official = engine.element('official')
    const commentary = engine.element('commentary')
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 197 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 97 })
    session.setAutoSyncEnabled(true)
    await session.applyOffset(10, { fromAuto: true })
    await session.seekLinkedPlayback(-8)
    await session.setPlaying(true)

    // Simulate keyframe quantization snapping official 0.35 s short of the requested +8 s jump.
    const originalSeekDetailed = engine.seekDetailed.bind(engine)
    vi.spyOn(engine, 'seekDetailed').mockImplementation(async (role, target, options) => {
      const adjusted = role === 'official' ? target - 0.35 : target
      return originalSeekDetailed(role, adjusted, options)
    })

    expect(await session.syncPlaybackToLive('official')).toBe(true)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    expect(measureFrames).toHaveBeenCalledTimes(1)
  })

  it('immediately jumps all lagging unaligned live streams (including symmetric rewind) to their safe live targets', async () => {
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

    // Case 2: unaligned with symmetric rewind (2 s each -> net offset 0): immediately jumps both and clears rewind.
    primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: 220, currentTime: 217 })
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 180, currentTime: 177 })
    await h.session.seekPlayback('official', -2)
    await h.session.seekPlayback('commentary', -2)
    expect(h.session.flush().appliedRewind).toEqual({ official: 2, commentary: 2 })
    expect(h.session.isPairAligned()).toBe(false)
    expect(await h.session.syncPlaybackToLive('official')).toBe(true)
    expect(official.currentTime).toBeCloseTo(217, 2)
    expect(commentary.currentTime).toBeCloseTo(177, 2)
    expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })

    // Case 3: both already at safe live target -> no-op.
    expect(await h.session.syncPlaybackToLive('official')).toBe(false)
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

  it('silently catches up single-stream live drift at 1.04x across 4 s GOP seals without starving', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10_000)
      const h = await harness({ load: false })
      await h.session.loadSource('official', descriptor({ url: 'app://app/buffer/s/official/index.m3u8' }))
      const video = h.engine.element('official')
      const runtime = (h.engine as unknown as { runtime: Map<SourceRole, { segmentDuration: number | null }> }).runtime.get('official')!
      runtime.segmentDuration = 4
      // 4 s GOP local buffer: safe margin = 6.5 s (safe target = 193.5), starve floor = 2.5 s.
      // Playhead drifted 3.2 s behind safe target (190.3).
      let seekableEnd = 200
      let playhead = 190.3
      primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd, currentTime: playhead })
      await h.session.setPlaying(true)

      let sawDriftRate = false
      let minHeadroom = Infinity
      // Step 90 s in 500 ms ticks: first 2 s cooldown after play + 1.5 s confirmation -> 1.04x (~68 s to eat 2.7 s lag).
      for (let elapsedMs = 500; elapsedMs <= 90_000; elapsedMs += 500) {
        playhead += 0.5 * video.playbackRate
        if (elapsedMs % 4000 === 0) seekableEnd += 4
        minHeadroom = Math.min(minHeadroom, seekableEnd - playhead)
        primeMediaElement(video, { duration: Infinity, seekableStart: 40, seekableEnd, currentTime: playhead })
        await vi.advanceTimersByTimeAsync(500)
        if (video.playbackRate === 1.04) sawDriftRate = true
      }

      expect(sawDriftRate).toBe(true)
      expect(video.playbackRate).toBe(1)
      expect(h.session.flush().liveDriftCatchingUp).toBe(false)
      expect(minHeadroom).toBeGreaterThanOrEqual(2.5)
      expect(h.session.roleLiveTarget('official')! - video.currentTime).toBeLessThanOrEqual(0.6)
    } finally {
      vi.useRealTimers()
    }
  })

  it('runs lockstep 1.04x on aligned dual live streams only on collective lag and never on single-role desync', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(20_000)
      const h = await harness()
      const official = h.engine.element('official')
      const commentary = h.engine.element('commentary')
      let tailO = 200
      let tailC = 100
      let posO = 197
      let posC = 97
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: tailO, currentTime: posO })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: tailC, currentTime: posC })
      await h.session.applyOffset(10, { fromAuto: true })
      posO = official.currentTime // 187
      posC = commentary.currentTime // 97
      await h.session.setPlaying(true)

      const step = async (ticks: number) => {
        for (let i = 0; i < ticks; i += 1) {
          posO += 0.5 * official.playbackRate
          posC += 0.5 * commentary.playbackRate
          tailO += 0.5
          tailC += 0.5
          primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: tailO, currentTime: posO })
          primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: tailC, currentTime: posC })
          await vi.advanceTimersByTimeAsync(500)
        }
      }

      // 1) Official lags 10 s (alignment holdback) while commentary is at live edge -> MUST stay 1.00x!
      await step(14)
      expect(official.playbackRate).toBe(1)
      expect(commentary.playbackRate).toBe(1)
      expect(h.session.flush().liveDriftCatchingUp).toBe(false)

      // 2) Now BOTH streams drift behind collectively by 3.0 s (upstream network hiccup, not user rewind).
      tailO += 3.0
      tailC += 3.0
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: tailO, currentTime: posO })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: tailC, currentTime: posC })

      let sawLockstep = false
      for (let i = 0; i < 160; i += 1) {
        posO += 0.5 * official.playbackRate
        posC += 0.5 * commentary.playbackRate
        tailO += 0.5
        tailC += 0.5
        primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: tailO, currentTime: posO })
        primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: tailC, currentTime: posC })
        await vi.advanceTimersByTimeAsync(500)
        // Lockstep invariant: both streams ALWAYS have the exact same playbackRate!
        expect(official.playbackRate).toBe(commentary.playbackRate)
        if (official.playbackRate === 1.04) sawLockstep = true
      }

      expect(sawLockstep).toBe(true)
      expect(official.playbackRate).toBe(1)
      expect(commentary.playbackRate).toBe(1)
      expect(h.session.flush().liveDriftCatchingUp).toBe(false)
      expect(h.session.flush().offsetSeconds).toBeCloseTo(10, 2)
      expect((tailC - 3) - posC).toBeLessThanOrEqual(0.6)

      // 3) If one role unloads while lockstep 1.04x is active, the sibling drops to 1.00x immediately (synchronously).
      tailO += 3.5
      tailC += 3.5
      primeMediaElement(official, { duration: Infinity, seekableStart: 0, seekableEnd: tailO, currentTime: posO })
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: tailC, currentTime: posC })
      await step(12)
      expect(official.playbackRate).toBe(1.04)
      expect(commentary.playbackRate).toBe(1.04)
      h.session.unloadSource('official')
      expect(commentary.playbackRate).toBe(1)
      expect(h.session.flush().liveDriftCatchingUp).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('respects manual rewind/long-pause holdback and yields immediately to setting toggle, cast, and peer sync', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(30_000)
      const h = await harness({ load: false })
      await h.session.loadSource('official', descriptor())
      const video = h.engine.element('official')
      let tail = 200
      let pos = 197
      primeMediaElement(video, { duration: Infinity, seekableStart: 0, seekableEnd: tail, currentTime: pos })
      await h.session.setPlaying(true)

      const step = async (ticks: number) => {
        for (let i = 0; i < ticks; i += 1) {
          pos += 0.5 * video.playbackRate
          tail += 0.5
          primeMediaElement(video, { duration: Infinity, seekableStart: 0, seekableEnd: tail, currentTime: pos })
          await vi.advanceTimersByTimeAsync(500)
        }
      }

      // Manual rewind marks manualHoldback -> background drift must stay 1.00x even at 5 s lag.
      await h.session.seekPlayback('official', -5)
      pos = video.currentTime
      await step(14)
      expect(video.playbackRate).toBe(1)

      // Clicking 追新 jumps to live and clears manualHoldback.
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      pos = video.currentTime

      // Pause for >= 3 s then resume -> also marks manualHoldback.
      await h.session.setPlaying(false)
      tail += 4
      await vi.advanceTimersByTimeAsync(4_000)
      primeMediaElement(video, { duration: Infinity, seekableStart: 0, seekableEnd: tail, currentTime: pos })
      await h.session.setPlaying(true)
      await step(14)
      expect(video.playbackRate).toBe(1)

      // Clear holdback via 追新, then let natural 3.5 s lag trigger 1.04x.
      expect(await h.session.syncPlaybackToLive('official')).toBe(true)
      pos = video.currentTime
      tail += 3.5
      await step(10)
      expect(video.playbackRate).toBe(1.04)
      expect(h.session.flush().liveDriftCatchingUp).toBe(true)

      // Starting LAN cast immediately drops 1.04x -> 1.00x.
      h.session.setCastActive(true)
      expect(video.playbackRate).toBe(1)
      expect(h.session.flush().liveDriftCatchingUp).toBe(false)

      // Stopping cast allows anti-drift to engage again after cooldown + confirmation.
      h.session.setCastActive(false)
      await step(10)
      expect(video.playbackRate).toBe(1.04)

      // Entering peer sync suspends 1.04x immediately.
      h.session.setPeerSyncActive(true)
      expect(video.playbackRate).toBe(1)
      h.session.setPeerSyncActive(false)
      await step(10)
      expect(video.playbackRate).toBe(1.04)

      // Turning off liveAutoDriftCatchup immediately drops 1.04x and keeps it off.
      h.session.updateSettings({ liveAutoDriftCatchup: false })
      expect(video.playbackRate).toBe(1)
      await step(10)
      expect(video.playbackRate).toBe(1)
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
      JSON.stringify({ bufferRetentionSeconds: 300, smallStepSeconds: 0.25, sidebarVisible: false, profileId: 'cs2/iem' }),
    )
    const session = new Session({ engine, storage, createSampler: () => null })
    sessions.push(session)
    expect(session.settings.bufferRetentionSeconds).toBe(300)
    expect(session.settings.smallStepSeconds).toBe(0.5)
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
    const { session, engine } = await harness({ official: 250, commentary: 250 })
    // Default bufferRetentionSeconds is 180 s: offsets above 180 s clamp to 180 s.
    const planDefault = await session.applyOffset(195)
    expect(planDefault).toMatchObject({ requestedOffset: 180, effectiveOffset: 180, limited: false })
    expect(timeOf(engine, 'official')).toBe(70)
    expect(session.flush()).toMatchObject({ requestedOffsetSeconds: 180, offsetSeconds: 180 })
    await session.nudgeOffset(5)
    expect(session.flush()).toMatchObject({ requestedOffsetSeconds: 180, offsetSeconds: 180 })

    // Lowering bufferRetentionSeconds to 60 s clamps manual offsets at 60 s on unbuffered VOD sources.
    session.updateSettings({ bufferRetentionSeconds: 60 })
    const plan60 = await session.applyOffset(65)
    expect(plan60).toMatchObject({ requestedOffset: 60, effectiveOffset: 60, limited: false })
    expect(timeOf(engine, 'official')).toBe(190)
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

describe('danmaku batch merge and history trimming', () => {
  it('applies same-frame and cross-frame duplicate merges consistently to both overlayOut and chatHistory in one commit', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null })
    sessions.push(session)
    await session.loadSource('commentary', descriptor({ label: '解说' }))
    primeMediaElement(engine.element('commentary'), { duration: 600, currentTime: 10 })
    session.configureDanmakuProcessing({ duplicateMode: 'combo' })

    const chatNotifications = vi.fn()
    session.subscribeChat(chatNotifications)

    // Enqueue 4 duplicate messages due in the same frame.
    const timeline = (session as unknown as { timeline: { push: (msg: Record<string, unknown>) => void } }).timeline
    for (let i = 1; i <= 4; i++) {
      timeline.push({
        id: `m-${i}`,
        text: '666',
        user: `u${i}`,
        color: '#fff',
        scheduleTime: 10,
        receivedAt: 1_000 + i,
      })
    }

    const firstOverlay = session.drainDanmaku()
    expect(firstOverlay).toHaveLength(1)
    expect(firstOverlay[0]?.duplicateCount).toBe(4)
    expect(session.chatHistory()).toHaveLength(1)
    expect(session.chatHistory()[0]?.duplicateCount).toBe(4)
    expect(chatNotifications).toHaveBeenCalledTimes(1)

    // Cross-frame burst of 3 more duplicates updates existing chatHistory in a single notification.
    chatNotifications.mockClear()
    for (let i = 5; i <= 7; i++) {
      timeline.push({
        id: `m-${i}`,
        text: '666',
        user: `u${i}`,
        color: '#fff',
        scheduleTime: 10,
        receivedAt: 2_000 + i,
      })
    }
    const secondOverlay = session.drainDanmaku()
    expect(secondOverlay).toHaveLength(0)
    expect(session.chatHistory()).toHaveLength(1)
    expect(session.chatHistory()[0]?.duplicateCount).toBe(7)
    expect(chatNotifications).toHaveBeenCalledTimes(1)
  })

  it('keeps temporary optimistic rows from evicting real rows at the 2000-message chat history cap', () => {
    const session = new Session({ storage: memoryStorage(), createSampler: () => null })
    sessions.push(session)
    const internal = session as unknown as {
      trimChatLog: (list: Array<Record<string, unknown>>) => Array<Record<string, unknown>>
    }
    const items: Array<Record<string, unknown>> = []
    for (let i = 0; i < 2000; i++) {
      items.push({ id: `real-${i}`, text: 'hi', user: 'u', color: '#fff', scheduleTime: i, receivedAt: i })
    }
    items.push({ id: 'opt-1', text: 'mine', user: 'me', color: '#fff', scheduleTime: 2001, receivedAt: 2001, optimistic: true })
    const kept = internal.trimChatLog(items)
    expect(kept).toHaveLength(2001)
    expect(kept[0]?.id).toBe('real-0')
    expect(kept.at(-1)?.id).toBe('opt-1')

    // Adding one more real row evicts only the oldest real row, keeping 2000 real + 1 optimistic.
    const next = internal.trimChatLog([
      ...kept,
      { id: 'real-2000', text: 'hi', user: 'u', color: '#fff', scheduleTime: 2002, receivedAt: 2002 },
    ])
    expect(next).toHaveLength(2001)
    expect(next[0]?.id).toBe('real-1')
    expect(next.some(item => item.id === 'opt-1')).toBe(true)
  })
})
