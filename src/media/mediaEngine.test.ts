import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MediaDescriptor } from '../core/types'
import { hlsLoader } from './hlsController'
import { MediaEngine } from './mediaEngine'
import { primeMediaElement } from '../test/setup'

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

const engines: MediaEngine[] = []

function makeEngine(...args: ConstructorParameters<typeof MediaEngine>): MediaEngine {
  const engine = new MediaEngine(...args)
  engines.push(engine)
  return engine
}

/** Wait for the microtask-coalesced notification to land. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Replace the setup stub's synchronous seek with one the test lands by hand, so the
 * timeout and supersession paths can be exercised. Real live streams answer a seek
 * asynchronously; the stub answering inside the assignment hides both cases.
 */
function manualSeek(element: HTMLMediaElement): (time: number) => void {
  let value = element.currentTime
  Object.defineProperty(element, 'currentTime', {
    configurable: true,
    get: () => value,
    set: (next: number) => {
      value = next
    },
  })
  return (time: number) => {
    value = time
    element.dispatchEvent(new Event('seeked'))
  }
}

/**
 * Give one element a multi-range buffer. The setup stub derives `buffered` from the
 * seekable window, so it can only ever describe a single range — not enough to show
 * that the scan looks past index 0.
 */
function setBufferedRanges(
  element: HTMLMediaElement,
  ranges: ReadonlyArray<readonly [number, number]>,
): void {
  const at = (index: number): readonly [number, number] => {
    const range = ranges[index]
    if (!range) throw new Error('INDEX_SIZE_ERR')
    return range
  }
  Object.defineProperty(element, 'buffered', {
    configurable: true,
    get: () =>
      ({
        length: ranges.length,
        start: (index: number) => at(index)[0],
        end: (index: number) => at(index)[1],
      }) as TimeRanges,
  })
}

afterEach(() => {
  while (engines.length > 0) engines.pop()?.dispose()
})

describe('MediaEngine element ownership', () => {
  it('keeps the same element across mount moves', () => {
    const engine = makeEngine()
    const main = document.createElement('div')
    const preview = document.createElement('div')
    const element = engine.element('official')

    engine.mount('official', main)
    expect(element.parentElement).toBe(main)

    engine.mount('official', preview)
    // The identity check is the point: a remount would have replaced the node and
    // thrown away the buffer with it.
    expect(engine.element('official')).toBe(element)
    expect(element.parentElement).toBe(preview)
    expect(main.childElementCount).toBe(0)
  })

  it('is a no-op when the element is already in the container', () => {
    const engine = makeEngine()
    const main = document.createElement('div')
    const element = engine.element('official')
    engine.mount('official', main)
    engine.mount('official', main)
    expect(main.childElementCount).toBe(1)
    expect(element.parentElement).toBe(main)
  })

  it('detaches on a null container', () => {
    const engine = makeEngine()
    const main = document.createElement('div')
    engine.mount('commentary', main)
    engine.mount('commentary', null)
    expect(main.childElementCount).toBe(0)
  })

  it('sets crossOrigin so frames can be read back for recognition', () => {
    const engine = makeEngine()
    // Without this a cross-origin frame taints the canvas and getImageData throws.
    expect(engine.element('official').crossOrigin).toBe('anonymous')
  })

  it('starts both roles muted', () => {
    const engine = makeEngine()
    expect(engine.element('official').muted).toBe(true)
    expect(engine.element('commentary').muted).toBe(true)
  })
})

describe('MediaEngine load', () => {
  it('restores playback rate on source replacement, unload and disposal', async () => {
    const engine = makeEngine()
    const official = engine.element('official')
    const commentary = engine.element('commentary')
    official.playbackRate = 0.95
    await engine.load('official', descriptor())
    expect(official.playbackRate).toBe(1)
    official.playbackRate = 1.05
    engine.unload('official')
    expect(official.playbackRate).toBe(1)
    commentary.playbackRate = 0.95
    engine.dispose()
    expect(commentary.playbackRate).toBe(1)
  })

  it('reports loading, then ready once metadata arrives', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    expect(engine.getState().official.status).toBe('loading')
    expect(engine.getState().official.attachMode).toBe('native')

    primeMediaElement(engine.element('official'), { duration: 600 })
    expect(engine.getState().official.status).toBe('ready')
    expect(engine.getState().official.timebase).toEqual({ kind: 'vod', duration: 600 })
  })

  it('marks the first presented frame, and only for the source that showed it', async () => {
    const engine = makeEngine()
    const element = engine.element('official')
    const callbacks: (() => void)[] = []
    Object.defineProperty(element, 'requestVideoFrameCallback', {
      configurable: true, value: (callback: () => void) => { callbacks.push(callback); return callbacks.length },
    })
    await engine.load('official', descriptor())
    primeMediaElement(element, { duration: 600 })
    // Metadata is not a picture.
    expect(engine.getState().official.status).toBe('ready')
    expect(engine.getState().official.firstFrame).toBe(false)
    // A frame from the first source arriving after a second load does not count for it.
    await engine.load('official', descriptor({ url: 'https://example.test/other.mp4' }))
    callbacks[0]!()
    expect(engine.getState().official.firstFrame).toBe(false)
    callbacks[1]!()
    expect(engine.getState().official.firstFrame).toBe(true)
  })

  it('applies the descriptor loop flag', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor({ kind: 'test', loop: true }))
    expect(engine.element('official').loop).toBe(true)
  })

  it('notifies subscribers about a state change', async () => {
    const engine = makeEngine()
    const seen: string[] = []
    engine.subscribe((state) => seen.push(state.official.status))
    await engine.load('official', descriptor())
    await flush()
    expect(seen).toContain('loading')
  })

  it('reports a fatal error when HLS cannot be played at all', async () => {
    const engine = makeEngine()
    await engine.load('commentary', descriptor({ kind: 'hls' }))
    const state = engine.getState().commentary
    // jsdom has no Media Source Extensions, which is the real "unsupported browser"
    // case: it must surface as an error, not as a source that silently never starts.
    expect(state.status).toBe('error')
    expect(state.error?.fatal).toBe(true)
    expect(state.attachMode).toBe('native')
  })

  it('coalesces a burst of media events into one notification', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600 })
    await flush()

    let calls = 0
    engine.subscribe(() => {
      calls += 1
    })
    for (let index = 0; index < 10; index += 1) {
      element.dispatchEvent(new Event('timeupdate'))
    }
    await flush()
    expect(calls).toBe(1)
  })
})

describe('MediaEngine snapshot', () => {
  it('is null before anything is loaded', () => {
    expect(makeEngine().snapshot('official')).toBeNull()
  })

  it('reports ready only once metadata has arrived', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    // No timebase yet, so the planner has nothing to work with.
    expect(engine.snapshot('official')).toBeNull()

    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 12 })
    expect(engine.snapshot('official')).toEqual({
      role: 'official',
      currentTime: 12,
      timebase: { kind: 'vod', duration: 600 },
      ready: true,
    })
  })

  it('reports a live timebase from the seekable range', async () => {
    const engine = makeEngine()
    await engine.load('commentary', descriptor({ label: '解说直播' }))
    primeMediaElement(engine.element('commentary'), {
      duration: Number.POSITIVE_INFINITY,
      seekableStart: 100,
      seekableEnd: 220,
      currentTime: 210,
    })
    expect(engine.snapshot('commentary')).toEqual({
      role: 'commentary',
      currentTime: 210,
      timebase: { kind: 'live', seekableStart: 100, seekableEnd: 220 },
      ready: true,
    })
    expect(engine.getState().commentary.isLive).toBe(true)
  })
})

describe('MediaEngine buffered range', () => {
  it('reports the end of the range holding the playhead', async () => {
    const engine = makeEngine()
    await engine.load('commentary', descriptor())
    primeMediaElement(engine.element('commentary'), {
      duration: Number.POSITIVE_INFINITY,
      seekableStart: 100,
      seekableEnd: 220,
      currentTime: 210,
    })

    // How much runway is left before the source stalls — what the rewind planner
    // checks a target against.
    expect(engine.getState().commentary.bufferedEnd).toBe(220)
  })

  it('still reports the range end when the playhead sits just before its start', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    primeMediaElement(engine.element('official'), {
      duration: Number.POSITIVE_INFINITY,
      seekableStart: 100,
      seekableEnd: 220,
      // Inside the 0.25s tolerance: right after a seek the playhead can land a few
      // milliseconds ahead of the range that was just filled for it.
      currentTime: 99.9,
    })

    expect(engine.getState().official.bufferedEnd).toBe(220)
  })

  it('falls back to the playhead itself when nothing is buffered', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    // An empty buffered list, as it is before the first bytes land.
    primeMediaElement(engine.element('official'), {
      duration: 600,
      seekableStart: 0,
      seekableEnd: 0,
      currentTime: 12,
    })

    // Reporting 0 here would read as "no runway" and make every rewind look unsafe.
    expect(engine.getState().official.bufferedEnd).toBe(12)
  })

  it('picks the covering range out of several, and ignores the ones it is not in', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 150 })
    setBufferedRanges(element, [
      [0, 30],
      [100, 220],
    ])
    element.dispatchEvent(new Event('progress'))

    // The second range answers, so the scan cannot be stopping at index 0.
    expect(engine.getState().official.bufferedEnd).toBe(220)

    // A playhead in the hole between two ranges belongs to neither.
    element.currentTime = 60
    expect(engine.getState().official.bufferedEnd).toBe(60)

    element.currentTime = 20
    expect(engine.getState().official.bufferedEnd).toBe(30)
  })
})

describe('MediaEngine seek', () => {
  it('refuses before metadata, because currentTime would be meaningless', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    await expect(engine.seek('official', 30)).resolves.toBe(false)
  })

  it('confirms a seek the element completed', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 100 })
    await expect(engine.seek('official', 60)).resolves.toBe(true)
    expect(engine.element('official').currentTime).toBe(60)
  })

  it('resolves immediately when already at the target', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    // A no-op assignment fires no `seeked` event, so waiting for one would hang.
    manualSeek(element)
    await expect(engine.seek('official', 100)).resolves.toBe(true)
    expect(element.currentTime).toBe(100)
  })

  it('clamps a rewind past the start of a live window', async () => {
    const engine = makeEngine()
    await engine.load('commentary', descriptor())
    primeMediaElement(engine.element('commentary'), {
      duration: Number.POSITIVE_INFINITY,
      seekableStart: 100,
      seekableEnd: 220,
      currentTime: 210,
    })
    // 30 s is outside the window; the element goes as far as it can and says so.
    await expect(engine.seek('commentary', 30)).resolves.toBe(true)
    expect(engine.element('commentary').currentTime).toBe(100)
  })

  it('fails a seek the element never answers', async () => {
    const engine = makeEngine({ seekTimeoutMs: 10 })
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    manualSeek(element)
    // Never landed, so claiming success would let auto sync report a false alignment.
    await expect(engine.seek('official', 60)).resolves.toBe(false)
  })

  it('fails a seek that landed somewhere else', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    const land = manualSeek(element)
    const pending = engine.seek('official', 60)
    land(75)
    await expect(pending).resolves.toBe(false)
  })

  it('fails the superseded seek and honours the newer one', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    const land = manualSeek(element)

    const first = engine.seek('official', 60)
    const second = engine.seek('official', 30)
    land(30)
    await expect(first).resolves.toBe(false)
    await expect(second).resolves.toBe(true)
  })

  it('fails a pending seek when the source is unloaded', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    manualSeek(element)
    const pending = engine.seek('official', 60)
    engine.unload('official')
    await expect(pending).resolves.toBe(false)
  })

  it('does not swallow 0.05s or 0.10s fine nudges under the 0.12s coarse tolerance', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })

    const assigned: number[] = []
    let time = 100
    Object.defineProperty(element, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (value: number) => {
        assigned.push(value)
        time = value
        element.dispatchEvent(new Event('seeked'))
      },
    })

    await expect(engine.seek('official', 99.95)).resolves.toBe(true)
    expect(assigned).toEqual([99.95])
    expect(element.currentTime).toBe(99.95)

    await expect(engine.seek('official', 99.85)).resolves.toBe(true)
    expect(assigned).toEqual([99.95, 99.85])
    expect(element.currentTime).toBe(99.85)
  })

  it('reports failure when a 0.05s fine seek emits seeked without actually moving, while keeping 0.12s keyframe tolerance on coarse seeks', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    const land = manualSeek(element)

    // Fine 0.05s step where the decoder snapped back to the starting position (0 actual movement).
    const stuckFine = engine.seek('official', 99.95)
    land(100)
    await expect(stuckFine).resolves.toBe(false)

    // Even when element.seeking is already true (in-flight seek), a stale `seeked` arriving while
    // `seeking === true` must be ignored, and the real `seeked` landing at origin must still fail.
    let seeking = true
    Object.defineProperty(element, 'seeking', { configurable: true, get: () => seeking })
    const stuckWhileSeeking = engine.seek('official', 99.95)
    let settledEarly = false
    void stuckWhileSeeking.then(() => { settledEarly = true })
    // Stale queued seeked from an older seek arrives while the newer seek is still in flight.
    land(99.95)
    await Promise.resolve()
    expect(settledEarly).toBe(false)
    // Real seeked arrives after seeking finishes, stuck back at 100 -> must fail.
    seeking = false
    land(100)
    await expect(stuckWhileSeeking).resolves.toBe(false)

    // Interleaved A -> B seek: A is superseded; a stale seeked arriving while B is still seeking
    // cannot prematurely settle B, and B settles true only once seeking clears at B's target.
    seeking = true
    const seekA = engine.seek('official', 80)
    const seekB = engine.seek('official', 70)
    await expect(seekA).resolves.toBe(false)
    let bSettled = false
    void seekB.then(() => { bSettled = true })
    land(70)
    await Promise.resolve()
    expect(bSettled).toBe(false)
    seeking = false
    land(70)
    await expect(seekB).resolves.toBe(true)

    // Exact 0.01s boundary (100.01 - 100 has IEEE-754 residue > 0.01) stays a safe no-op by default,
    // while explicit toleranceSeconds: 0 enforces strict equality.
    land(100)
    await expect(engine.seek('official', 100.01)).resolves.toBe(true)
    const zeroTol = engine.seek('official', 100.005, { toleranceSeconds: 0 })
    land(100.005)
    await expect(zeroTol).resolves.toBe(true)

    // Explicit fine tolerance option enforces exact landing accuracy.
    const strictFail = engine.seek('official', 99.95, { toleranceSeconds: 0.01 })
    land(99.97)
    await expect(strictFail).resolves.toBe(false)

    const strictOk = engine.seek('official', 99.95, { toleranceSeconds: 0.01 })
    land(99.955)
    await expect(strictOk).resolves.toBe(true)

    // Coarse jump keeps the 0.12s keyframe landing tolerance.
    const coarseOk = engine.seek('official', 60)
    land(60.1)
    await expect(coarseOk).resolves.toBe(true)

    // True no-op within 0.01s still resolves immediately without hanging.
    await expect(engine.seek('official', 60.105)).resolves.toBe(true)
    await expect(engine.seek('official', Number.NaN)).resolves.toBe(false)
  })

  it('uses state-preserving moveBefore when relocating an already-connected video between connected hosts', () => {
    const engine = makeEngine()
    const hostA = document.createElement('div')
    const hostB = document.createElement('div')
    document.body.append(hostA, hostB)
    try {
      const video = engine.element('official')
      engine.mount('official', hostA)
      expect(video.parentElement).toBe(hostA)

      const moveBefore = vi.fn((node: Node, child: Node | null) => {
        hostB.insertBefore(node, child)
      })
      Object.defineProperty(hostB, 'moveBefore', { configurable: true, value: moveBefore })
      const appendSpy = vi.spyOn(hostB, 'appendChild')

      engine.mount('official', hostB)
      expect(moveBefore).toHaveBeenCalledExactlyOnceWith(video, null)
      expect(appendSpy).not.toHaveBeenCalled()
      expect(video.parentElement).toBe(hostB)
    } finally {
      hostA.remove()
      hostB.remove()
    }
  })
})

describe('MediaEngine audio and unload', () => {
  it('gives audio to exactly one role', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    await engine.load('commentary', descriptor())

    engine.setAudioRole('commentary')
    expect(engine.element('commentary').muted).toBe(false)
    expect(engine.element('official').muted).toBe(true)


    engine.setAudioRole('official')
    expect(engine.element('official').muted).toBe(false)
    expect(engine.element('commentary').muted).toBe(true)
  })

  it('unmutes when the volume is raised from silence', () => {
    const engine = makeEngine()
    engine.setVolume('commentary', 0.5)
    expect(engine.element('commentary').muted).toBe(false)
    expect(engine.element('commentary').volume).toBe(0.5)
  })

  it('clamps volume to the valid range', () => {
    const engine = makeEngine()
    engine.setVolume('official', 4)
    expect(engine.element('official').volume).toBe(1)
    engine.setVolume('official', -2)
    expect(engine.element('official').volume).toBe(0)
  })

  it('records the level in state before any source is loaded', async () => {
    const engine = makeEngine()
    const seen: number[] = []
    engine.subscribe((state) => seen.push(state.commentary.volume))
    engine.setVolume('commentary', 0.4)
    await flush()
    const state = engine.getState().commentary
    // The overlay renders the slider from state, not from the element. Taking the level onto
    // the element alone made the control spring back to 0 until a source happened to load.
    expect(state.status).toBe('empty')
    expect(state.volume).toBeCloseTo(0.4, 5)
    expect(state.muted).toBe(false)
    expect(seen).toContain(0.4)
  })

  it('records a mute toggle on an empty source too', () => {
    const engine = makeEngine()
    engine.setVolume('official', 0.8)
    engine.setMuted('official', true)
    expect(engine.getState().official).toMatchObject({ volume: 0.8, muted: true })
    engine.setMuted('official', false)
    expect(engine.getState().official).toMatchObject({ volume: 0.8, muted: false })
  })

  it('does not notify when an empty source is set to the level it already has', async () => {
    const engine = makeEngine()
    engine.setVolume('official', 0.5)
    await flush()
    let notifications = 0
    // `subscribe` does not replay the current state, so the count starts from real changes.
    engine.subscribe(() => {
      notifications += 1
    })
    engine.setVolume('official', 0.5)
    engine.setMuted('official', false)
    await flush()
    expect(notifications).toBe(0)
  })

  it('keeps volume and mute across an unload', async () => {
    const engine = makeEngine()
    await engine.load('commentary', descriptor())
    engine.setVolume('commentary', 0.25)
    engine.unload('commentary')
    const state = engine.getState().commentary
    // Re-picking the volume after every source change would be tedious.
    expect(state.volume).toBe(0.25)
    expect(state.muted).toBe(false)
    expect(state.status).toBe('empty')
    expect(state.descriptor).toBeNull()
    expect(engine.snapshot('commentary')).toBeNull()
  })

  it('removes the elements on dispose', () => {
    const engine = new MediaEngine()
    const host = document.createElement('div')
    engine.mount('official', host)
    engine.dispose()
    expect(host.childElementCount).toBe(0)
  })

  it('includes totalVideoFrames alongside droppedFrames in playbackSample', () => {
    const engine = makeEngine()
    const video = engine.element('official')
    Object.defineProperty(video, 'getVideoPlaybackQuality', {
      configurable: true,
      value: () => ({
        creationTime: 100,
        totalVideoFrames: 360,
        droppedVideoFrames: 3,
        corruptedVideoFrames: 0,
      }),
    })
    const sample = engine.playbackSample('official')
    expect(sample.droppedFrames).toBe(3)
    expect(sample.totalVideoFrames).toBe(360)
  })
})

describe('MediaEngine seek revision split, bidirectional CC, and seekDetailed cleanliness', () => {
  const originalHlsLoader = hlsLoader.load
  afterEach(() => {
    hlsLoader.load = originalHlsLoader
  })

  function asyncSeekControl(element: HTMLMediaElement) {
    let time = element.currentTime
    let seeking = false
    Object.defineProperty(element, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (next: number) => {
        time = next
        seeking = true
        element.dispatchEvent(new Event('seeking'))
      },
    })
    Object.defineProperty(element, 'seeking', {
      configurable: true,
      get: () => seeking,
    })
    return {
      land(at: number, clearSeeking = true) {
        time = at
        if (clearSeeking) seeking = false
        element.dispatchEvent(new Event('seeked'))
      },
      emitExternalSeeking() {
        element.dispatchEvent(new Event('seeking'))
      },
      setSeeking(value: boolean) {
        seeking = value
      },
    }
  }

  function makeFakeHlsModule() {
    const instances: FakeHls[] = []
    class FakeHls {
      static isSupported = () => true
      static Events = {
        MANIFEST_PARSED: 'manifestParsed',
        LEVEL_LOADED: 'levelLoaded',
        LEVEL_SWITCHING: 'levelSwitching',
        LEVEL_SWITCHED: 'levelSwitched',
        FRAG_CHANGED: 'fragChanged',
        ERROR: 'error',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      handlers = new Map<string, (...args: any[]) => void>()
      levels: unknown[] = []
      media: HTMLVideoElement | null = null
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      destroy = vi.fn(() => { this.media?.removeAttribute('src'); this.media = null })
      constructor() { instances.push(this) }
      on(event: string, handler: (...args: any[]) => void) { this.handlers.set(event, handler) }
      loadSource() {}
      attachMedia(video: HTMLVideoElement) { this.media = video; video.src = 'blob:fake-hls' }
      emitFragChanged(cc: number, sn = 1) {
        this.handlers.get('fragChanged')?.('fragChanged', {
          frag: { cc, sn, start: sn * 2, duration: 2 },
        })
      }
      emitError(details: string, fatal = false) {
        this.handlers.get('error')?.('error', { type: 'mediaError', fatal, details })
      }
    }
    return {
      instances,
      module: { default: FakeHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>,
    }
  }

  it('splits active seekRevision from nativeSeekRevision across engine seeks and external DOM seeking', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 100 })
    const ctrl = asyncSeekControl(element)

    expect(engine.playbackRevisions('official')).toMatchObject({ seekRevision: 0, nativeSeekRevision: 0 })

    // External DOM `seeking` (e.g. browser/HLS internal seek) MUST NOT bump active `seekRevision`.
    ctrl.emitExternalSeeking()
    expect(engine.playbackRevisions('official')).toMatchObject({ seekRevision: 0, nativeSeekRevision: 1 })
    expect(engine.playbackSample('official')).toMatchObject({ seekRevision: 0, nativeSeekRevision: 1 })

    // Active engine seek bumps `seekRevision` once and `nativeSeekRevision` once via the DOM `seeking` event.
    const pending = engine.seekDetailed('official', 80)
    ctrl.land(80)
    const outcome = await pending
    expect(outcome).toMatchObject({ ok: true, dispatched: true, settled: true, clean: true, reason: 'landed' })
    expect(engine.playbackRevisions('official')).toMatchObject({ seekRevision: 1, nativeSeekRevision: 2 })
  })

  it('tracks reverse HLS continuity changes in continuityRevision without inflating forward discontinuities', async () => {
    const fake = makeFakeHlsModule()
    hlsLoader.load = async () => fake.module
    const engine = makeEngine()
    await engine.load('official', descriptor({ kind: 'hls', url: 'https://example.test/live.m3u8' }))
    const hls = fake.instances[0]!

    hls.emitFragChanged(1, 1)
    expect(engine.playbackRevisions('official')).toMatchObject({ discontinuities: 0, continuityRevision: 0 })

    // Forward continuity change 1 -> 3 increments both `discontinuities` and `continuityRevision`.
    hls.emitFragChanged(3, 2)
    expect(engine.playbackRevisions('official')).toMatchObject({ discontinuities: 1, continuityRevision: 1 })

    // Reverse continuity change 3 -> 2 increments `continuityRevision` while keeping `discontinuities` forward-only.
    hls.emitFragChanged(2, 3)
    expect(engine.playbackRevisions('official')).toMatchObject({ discontinuities: 1, continuityRevision: 2 })
    expect(engine.playbackSample('official')).toMatchObject({ discontinuities: 1, continuityRevision: 2 })
  })

  it('enforces conservative seekDetailed cleanliness gates across keyframe-miss, timeout/overlap, extra seeking, HLS hole-seek errors, and reload reset', async () => {
    const fake = makeFakeHlsModule()
    hlsLoader.load = async () => fake.module
    const engine = makeEngine({ seekTimeoutMs: 15 })
    await engine.load('official', descriptor({ kind: 'hls', url: 'https://example.test/live.m3u8' }))
    const element = engine.element('official')
    primeMediaElement(element, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 196 })
    const ctrl = asyncSeekControl(element)

    // 1. Clean no-op within 0.01 s.
    await expect(engine.seekDetailed('official', 196.005)).resolves.toMatchObject({
      ok: true, dispatched: false, settled: true, clean: true, reason: 'noop',
    })

    // 2. Clean keyframe miss (single seeking + seeked, outside landing tolerance).
    const missRun = engine.seekDetailed('official', 191)
    ctrl.land(192)
    await expect(missRun).resolves.toMatchObject({
      ok: false, dispatched: true, settled: true, clean: true, reason: 'keyframe-miss',
    })

    // 3. Extra native `seeking` during seek B (nativeSeekDelta === 2) -> clean: false, reason: 'ambiguous'.
    const extraSeekRun = engine.seekDetailed('official', 185)
    ctrl.emitExternalSeeking()
    ctrl.land(185)
    await expect(extraSeekRun).resolves.toMatchObject({
      ok: true, dispatched: true, settled: true, clean: false, reason: 'ambiguous',
    })

    // 4. HLS `bufferSeekOverHole` error during seek -> clean: false, reason: 'ambiguous'.
    const hlsHoleRun = engine.seekDetailed('official', 180)
    fake.instances[0]!.emitError('bufferSeekOverHole')
    ctrl.land(180)
    await expect(hlsHoleRun).resolves.toMatchObject({
      ok: true, dispatched: true, settled: true, clean: false, reason: 'ambiguous',
    })

    // 5. Seek A times out -> latches unsettled seek state, so subsequent seek B (and an immediate no-op)
    // report `clean: false` until recovery or source reload clears the latch.
    const timedOut = await engine.seekDetailed('official', 170)
    expect(timedOut).toMatchObject({ ok: false, dispatched: true, settled: false, clean: false, reason: 'timeout' })

    // Clear seeking flag and run seek B: still ambiguous because A timed out on this source.
    ctrl.setSeeking(false)
    const afterTimeout = engine.seekDetailed('official', 160)
    ctrl.land(160)
    await expect(afterTimeout).resolves.toMatchObject({
      ok: true, dispatched: true, settled: true, clean: false, reason: 'ambiguous',
    })
    await expect(engine.seekDetailed('official', 160)).resolves.toMatchObject({
      ok: true, dispatched: false, settled: true, clean: false, reason: 'ambiguous',
    })

    // Reloading source resets `hadUnsettledSeek = false`, restoring clean accounting.
    await engine.load('official', descriptor({ kind: 'hls', url: 'https://example.test/live-2.m3u8' }))
    primeMediaElement(element, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 196 })
    const ctrl2 = asyncSeekControl(element)
    const afterReload = engine.seekDetailed('official', 190)
    ctrl2.land(190)
    await expect(afterReload).resolves.toMatchObject({
      ok: true, dispatched: true, settled: true, clean: true, reason: 'landed',
    })
  })

  it('self-heals hadUnsettledSeek on idle seeked and sustained clean playback progress without stream reload, and tracks mediaResetRevision', async () => {
    const fake = makeFakeHlsModule()
    hlsLoader.load = async () => fake.module
    const engine = makeEngine({ seekTimeoutMs: 15 })
    await engine.load('official', descriptor({ kind: 'hls', url: 'https://example.test/live.m3u8' }))
    const element = engine.element('official')
    primeMediaElement(element, { duration: Infinity, seekableStart: 0, seekableEnd: 200, currentTime: 196 })
    await element.play()
    let time = 196
    let seeking = false
    Object.defineProperty(element, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (next: number) => {
        time = next
        seeking = true
        element.dispatchEvent(new Event('seeking'))
      },
    })
    Object.defineProperty(element, 'seeking', { configurable: true, get: () => seeking })
    const land = (at: number) => {
      time = at
      seeking = false
      element.dispatchEvent(new Event('seeked'))
    }

    // 1. Seek A times out -> idle `seeked` later arrives when no seek is pending -> clears hadUnsettledSeek!
    const timedOut1 = await engine.seekDetailed('official', 180)
    expect(timedOut1).toMatchObject({ settled: false, clean: false, reason: 'timeout' })
    land(180)
    const afterIdleSeeked = engine.seekDetailed('official', 175)
    land(175)
    await expect(afterIdleSeeked).resolves.toMatchObject({ ok: true, settled: true, clean: true, reason: 'landed' })

    // 2. Seek B times out -> Seek C overlaps (clean: false) -> sudden +10s jump must NOT clear latch ->
    // smooth >= 0.15s forward playback DOES clear latch without reloading the stream!
    const timedOut2 = await engine.seekDetailed('official', 170)
    expect(timedOut2).toMatchObject({ settled: false, clean: false, reason: 'timeout' })
    seeking = false
    const overlapping = engine.seekDetailed('official', 165)
    land(165)
    await expect(overlapping).resolves.toMatchObject({ ok: true, settled: true, clean: false, reason: 'ambiguous' })

    // Large discontinuous jump (+10 s) must NOT clear hadUnsettledSeek.
    engine.playbackSample('official')
    time = 175
    engine.playbackSample('official')
    await expect(engine.seekDetailed('official', 175)).resolves.toMatchObject({ clean: false, reason: 'ambiguous' })

    // Smooth playback progression (+0.2 s) clears hadUnsettledSeek cleanly.
    time = 175.2
    element.dispatchEvent(new Event('timeupdate'))
    const recovered = engine.seekDetailed('official', 170)
    land(170)
    await expect(recovered).resolves.toMatchObject({ ok: true, settled: true, clean: true, reason: 'landed' })

    // 2b. While PAUSED: Seek A times out -> Seek B settles (clean:false, stage 2->1) ->
    // immediate no-op stays clean:false -> next clean dispatched Seek C restores stage 0 (clean:true)!
    element.pause()
    const pausedTimeout = await engine.seekDetailed('official', 160)
    expect(pausedTimeout).toMatchObject({ settled: false, clean: false, reason: 'timeout' })
    const pausedSeekB = engine.seekDetailed('official', 155)
    land(155)
    await expect(pausedSeekB).resolves.toMatchObject({ ok: true, settled: true, clean: false, reason: 'ambiguous' })
    await expect(engine.seekDetailed('official', 155)).resolves.toMatchObject({
      ok: true, dispatched: false, settled: true, clean: false, reason: 'ambiguous',
    })
    const pausedSeekC = engine.seekDetailed('official', 150)
    land(150)
    await expect(pausedSeekC).resolves.toMatchObject({ ok: true, settled: true, clean: true, reason: 'landed' })
    await expect(engine.seekDetailed('official', 150)).resolves.toMatchObject({
      ok: true, dispatched: false, settled: true, clean: true, reason: 'noop',
    })

    // 3. Fatal MEDIA_ERROR triggers onMediaReset -> bumps mediaResetRevision and notifies subscribers.
    const resets: string[] = []
    const offReset = engine.onMediaReset(role => resets.push(role))
    expect(engine.playbackRevisions('official').mediaResetRevision).toBe(0)
    ;(fake.instances[0] as unknown as { recoverMediaError?: () => void }).recoverMediaError = vi.fn()
    fake.instances[0]!.handlers.get('error')?.('error', { type: 'mediaError', fatal: true, details: 'fragParsingError' })
    expect(engine.playbackRevisions('official').mediaResetRevision).toBe(1)
    expect(resets).toEqual(['official'])
    offReset()
  })

  it('suppresses fake droppedFrames in playbackSample when mounted in a non-live pip-parked container', () => {
    const engine = new MediaEngine()
    const video = engine.element('commentary')
    Object.defineProperty(video, 'getVideoPlaybackQuality', {
      configurable: true,
      value: () => ({ totalVideoFrames: 300, droppedVideoFrames: 220, corruptedVideoFrames: 0, creationTime: 0 }),
    })
    const parked = document.createElement('span')
    parked.className = 'pip-parked'
    document.body.appendChild(parked)
    engine.mount('commentary', parked)
    try {
      const parkedSample = engine.playbackSample('commentary')
      expect(parkedSample.droppedFrames).toBeNull()
      expect(parkedSample.droppedFramesSuppressed).toBe(true)
      expect(parkedSample.totalVideoFrames).toBe(300)

      parked.classList.add('is-live')
      const liveSample = engine.playbackSample('commentary')
      expect(liveSample.droppedFrames).toBe(220)
      expect(liveSample.droppedFramesSuppressed).toBe(false)
    } finally {
      engine.dispose()
      parked.remove()
    }
  })

  it('exposes rewindWindowExpired and mediaResetRevision in playbackSample and surfaces reportPlaybackResumeError cleanly', async () => {
    const engine = makeEngine()
    await engine.load('official', descriptor())
    primeMediaElement(engine.element('official'), { duration: Infinity, seekableStart: 100, seekableEnd: 200, currentTime: 180 })
    expect(engine.playbackSample('official')).toMatchObject({
      rewindWindowExpired: false,
      mediaResetRevision: 0,
    })

    // reportPlaybackResumeError mirrors setPlaying(true) autoplay refusal UI.
    const autoplayErr = Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' })
    engine.reportPlaybackResumeError('official', autoplayErr)
    expect(engine.getState().official.error).toMatchObject({
      fatal: false,
      message: '浏览器拒绝了自动播放',
      hint: '请点击「播放」重试',
    })

    engine.reportPlaybackResumeError('official', new Error('decoder failed'))
    expect(engine.getState().official.error).toMatchObject({
      fatal: false,
      message: '浏览器拒绝了自动播放',
      hint: '请点击「播放」重试',
    })

    // Confirming playback via setPlaying(true) / 'playing' event clears the non-fatal resume error cleanly.
    await engine.setPlaying(true)
    expect(engine.getState().official.error).toBeNull()

    // A late reportPlaybackResumeError MUST NOT overwrite an existing real media error.
    const internal = engine as unknown as { commitRoleState: (r: 'official', s: unknown) => void }
    internal.commitRoleState('official', {
      ...engine.getState().official,
      error: { fatal: false, message: '回看位置已超出本地缓冲窗口，已暂停以保留当前对齐状态' },
    })
    engine.reportPlaybackResumeError('official', autoplayErr)
    expect(engine.getState().official.error?.message).toBe('回看位置已超出本地缓冲窗口，已暂停以保留当前对齐状态')

    // Unloading clears rewindWindowExpired cleanly.
    engine.unload('official')
    expect(engine.playbackSample('official').rewindWindowExpired).toBe(false)
  })
})
