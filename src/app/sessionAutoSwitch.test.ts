import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session, type SessionOptions } from './session'
import { DEFAULT_SETTINGS, SETTINGS_KEY, type AppSettings } from './settings'
import { apiClient } from './apiClient'
import { CAMERA_STORAGE_KEY, CameraStore } from './camera'
import { readCommentaryCameraCrop, setCameraStoreForTests } from './cameraState'
import type { MediaDescriptor, SourceRole } from '../core/types'
import { FrameHashSampler, type SceneCheckResult } from '../sync/frameHashSampler'
import { FrameGrabber } from '../recognition/frameGrabber'
import { hlsLoader } from '../media/hlsController'
import type { HashRequest, HashResponse } from '../sync/frameHashProtocol'
import type { SceneRelationStatus } from '../sync/frameHashCore.mjs'
import type { BufferState } from '../../electron/bufferManager'
import type { FeatureEvent } from '../../electron/featureContracts'

function fakeTimeRanges(start: number, end: number): TimeRanges {
  return {
    length: 1,
    start: () => start,
    end: () => end,
  }
}

function makeDescriptor(role: SourceRole, url = `https://example.com/${role}.m3u8`): MediaDescriptor {
  return {
    kind: 'hls',
    url,
    input: url,
    label: role === 'official' ? '官方流' : '解说流',
    loop: false,
    viaProxy: false,
    platform: role === 'official' ? 'twitch' : 'douyu',
    sourceRoom: role === 'official' ? 'official_room' : '123456',
  }
}

function primePlayableVideo(
  video: HTMLVideoElement,
  opts: {
    currentTime?: number
    readyState?: number
    paused?: boolean
    seekable?: [number, number]
    audioDecodedBytes?: number | null
    audioTracks?: Array<{ enabled: boolean }> | null
  } = {},
) {
  let current = opts.currentTime ?? 100
  let paused = opts.paused ?? false
  let readyState = opts.readyState ?? 4
  let seeking = false
  let decodedAudioBytes = opts.audioDecodedBytes === undefined ? 4096 : opts.audioDecodedBytes
  let audioTracks = opts.audioTracks ?? null
  const [start, end] = opts.seekable ?? [0, 300]
  Object.defineProperties(video, {
    currentTime: {
      configurable: true,
      get: () => current,
      set: (next: number) => { current = next },
    },
    paused: { configurable: true, get: () => paused },
    ended: { configurable: true, get: () => false },
    seeking: { configurable: true, get: () => seeking },
    readyState: { configurable: true, get: () => readyState },
    duration: { configurable: true, get: () => Number.POSITIVE_INFINITY },
    buffered: { configurable: true, get: () => fakeTimeRanges(start, end) },
    seekable: { configurable: true, get: () => fakeTimeRanges(start, end) },
    videoWidth: { configurable: true, get: () => 1280 },
    videoHeight: { configurable: true, get: () => 720 },
  })
  if (decodedAudioBytes !== null) {
    Object.defineProperty(video, 'webkitAudioDecodedByteCount', {
      configurable: true,
      get: () => decodedAudioBytes,
    })
  }
  if (audioTracks !== null) {
    Object.defineProperty(video, 'audioTracks', {
      configurable: true,
      get: () => audioTracks,
    })
  }
  video.play = vi.fn(async () => { paused = false; video.dispatchEvent(new Event('playing')) })
  video.pause = vi.fn(() => { paused = true; video.dispatchEvent(new Event('pause')) })
  return {
    setTime(t: number) { current = t },
    getTime() { return current },
    setReadyState(r: number) { readyState = r },
    setPaused(p: boolean) { paused = p },
    setSeeking(s: boolean) { seeking = s },
    setAudioDecodedBytes(bytes: number) { decodedAudioBytes = bytes },
    setAudioTracks(next: Array<{ enabled: boolean }> | null) {
      audioTracks = next
      if (next !== null && !Object.prototype.hasOwnProperty.call(video, 'audioTracks')) {
        Object.defineProperty(video, 'audioTracks', { configurable: true, get: () => audioTracks })
      }
    },
  }
}

interface AutoSwitchHarnessOptions {
  settings?: Partial<AppSettings>
  checkScene?: SessionOptions['checkScene']
  measureFrames?: SessionOptions['measureFrames']
  officialUrl?: string
  commentaryUrl?: string
  commentaryDescriptor?: Partial<MediaDescriptor>
  commentaryAudioDecodedBytes?: number | null
  commentaryAudioTracks?: Array<{ enabled: boolean }> | null
  withDesktopBridge?: boolean
}

async function createHarness(opts: AutoSwitchHarnessOptions = {}) {
  let clock = 10_000
  const storageMap = new Map<string, string>()
  const initialSettings: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...opts.settings,
    volume: { ...DEFAULT_SETTINGS.volume, ...(opts.settings?.volume ?? {}) },
    muted: { ...DEFAULT_SETTINGS.muted, ...(opts.settings?.muted ?? {}) },
  }
  storageMap.set(SETTINGS_KEY, JSON.stringify(initialSettings))
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value) },
  }

  let nextRelation: SceneCheckResult | SceneRelationStatus = 'matched'
  const checkSceneCalls: Array<{ offset: number; minCapturedAt?: number; requireVerifiedMapping?: boolean }> = []
  const checkScene: SessionOptions['checkScene'] = opts.checkScene ?? (async (offset, options) => {
    checkSceneCalls.push({ offset, ...options })
    return nextRelation
  })

  const bufferListeners = new Set<(state: BufferState) => void>()
  const featureListeners = new Set<(event: FeatureEvent) => void>()
  vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation((listener) => {
    bufferListeners.add(listener)
    return () => { bufferListeners.delete(listener) }
  })
  vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation((listener) => {
    featureListeners.add(listener)
    return () => { featureListeners.delete(listener) }
  })
  vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)

  const session = new Session({
    storage,
    now: () => clock,
    monotonicNow: () => clock,
    checkScene,
    measureFrames: opts.measureFrames,
  })

  const engineLoad = vi.spyOn(session.engine, 'load').mockImplementation(async (role, descriptor) => {
    // Directly commit ready state via MediaEngine's internal state + readElement flow.
    const stateMap = (session.engine as unknown as { state: Record<SourceRole, unknown>; commitRoleState: (r: SourceRole, s: unknown) => void; notify: () => void })
    const prev = session.engine.getState()[role]
    stateMap.commitRoleState(role, {
      ...prev,
      descriptor,
      status: 'ready',
      error: null,
      firstFrame: true,
    })
    stateMap.notify()
  })

  const vOfficial = primePlayableVideo(session.engine.element('official'), { currentTime: 100 })
  const vCommentary = primePlayableVideo(session.engine.element('commentary'), {
    currentTime: 100,
    ...(opts.commentaryAudioDecodedBytes !== undefined ? { audioDecodedBytes: opts.commentaryAudioDecodedBytes } : {}),
    ...(opts.commentaryAudioTracks !== undefined ? { audioTracks: opts.commentaryAudioTracks } : {}),
  })

  await session.loadSource('official', makeDescriptor('official', opts.officialUrl))
  await session.loadSource('commentary', {
    ...makeDescriptor('commentary', opts.commentaryUrl),
    ...(opts.commentaryDescriptor ?? {}),
  })
  // Trigger initial readElement so MediaEngine caches wasPlayableReady = true.
  session.engine.element('official').dispatchEvent(new Event('playing'))
  session.engine.element('commentary').dispatchEvent(new Event('playing'))
  await session.setPlaying(true)
  await vi.advanceTimersByTimeAsync(0)

  const tick = async (count = 1, stepMs = 500, advanceMedia = true) => {
    for (let i = 0; i < count; i++) {
      clock += stepMs
      if (advanceMedia) {
        vOfficial.setTime(vOfficial.getTime() + stepMs / 1000)
        vCommentary.setTime(vCommentary.getTime() + stepMs / 1000)
      }
      await vi.advanceTimersByTimeAsync(stepMs)
      await Promise.resolve()
    }
  }

  return {
    session,
    engineLoad,
    vOfficial,
    vCommentary,
    checkSceneCalls,
    getClock: () => clock,
    setClock: (next: number) => { clock = next },
    setRelation: (rel: SceneCheckResult | SceneRelationStatus) => { nextRelation = rel },
    emitBuffer: (state: BufferState) => { for (const fn of bufferListeners) fn(state) },
    emitFeature: (event: FeatureEvent) => { for (const fn of featureListeners) fn(event) },
    tick,
  }
}

describe('Session auto-switch commentary integration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setCameraStoreForTests(new CameraStore(null))
  })

  afterEach(() => {
    setCameraStoreForTests(null)
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('ignores 4s cutaways, switches to commentary after 6s sustained divergence, and returns after 5s dwell + 3s match', async () => {
    const h = await createHarness({ settings: { autoSwitchCommentary: true, autoSwitchBackToOfficial: true } })
    try {
      // Establish 1.5 s aligned baseline (4 ticks = 0, 500, 1000, 1500 ms).
      h.setRelation('matched')
      await h.tick(4)
      expect(h.session.snapshot.mainRole).toBe('official')

      // 4 s replay cutaway -> stays on official.
      h.setRelation('diverged')
      await h.tick(9) // 0..4000 ms elapsed
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)

      // Match clears cutaway.
      h.setRelation('matched')
      await h.tick(1)

      // 6 s sustained divergence -> switches to commentary (0..6000 ms = 13 ticks).
      h.setRelation('diverged')
      await h.tick(12) // 5500 ms elapsed
      expect(h.session.snapshot.mainRole).toBe('official')
      await h.tick(1) // 6000 ms elapsed
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // 5 s dwell + 3 s match -> returns to official.
      h.setRelation('matched')
      await h.tick(9) // 4500 ms since switch (still under 5 s dwell)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      await h.tick(1) // 5000 ms since switch + > 3 s continuous matched
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('High #1: preserves auto-switch return ownership across stalls, reconnects, buffer revival, quality switch, failed resolve, and manual seek', async () => {
    const h = await createHarness({
      settings: { autoSwitchCommentary: true, autoSwitchBackToOfficial: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // 1. Stall episode on official + recovery -> must NOT clear autoSwitchedToCommentary!
      await h.tick(6, 500, false) // frozen media triggers stall
      await h.tick(4, 500, true) // resumes -> triggers stall recovery
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      // 2. Failed resolve (`beginSourceChange` + `endSourceChange`) -> preserves ownership!
      const gen = h.session.beginSourceChange('official')
      h.session.endSourceChange('official', gen)
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // 3. Quality switch (`loadSource(..., { preserveQualityOp: true })`) -> preserves ownership!
      await h.session.loadSource(
        'official',
        makeDescriptor('official', 'app://app/buffer/s1/official/g2/index.m3u8'),
        { preserveQualityOp: true, skipHevcRecovery: true },
      )
      h.session.engine.element('official').dispatchEvent(new Event('playing'))
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      // 4. Local buffer revival via rotated buffer URL -> preserves ownership!
      h.emitBuffer({
        role: 'official',
        state: 'ready',
        seconds: 12,
        url: 'app://app/buffer/s1/official/g3/index.m3u8',
        stream: {
          quality: '1080p',
          bufferGeneration: 3,
        },
      } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      h.session.engine.element('official').dispatchEvent(new Event('playing'))
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // 5. Wait out the 3 s post-reset cooldown, then 3 s continuous matched -> reliably returns to official!
      h.setRelation('matched')
      await h.tick(6) // 3000 ms cooldown clears
      await h.tick(7) // 3000 ms continuous matched
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('High #1b: enforces hard 2-attempt / 10s budget on commentary error while auto-switched and revokes back to official', async () => {
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.7, commentary: 1 },
        muted: { official: false, commentary: false },
      },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(true)

      // Commentary enters recovering error state -> stays on commentary within 10 s deadline.
      const internal = h.session.engine as unknown as { commitRoleState: (r: SourceRole, s: unknown) => void; notify: () => void }
      internal.commitRoleState('commentary', {
        ...h.session.engine.getState().commentary,
        status: 'error',
        error: { fatal: true, recovering: true, message: 'network drop' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      // Advance past the 10 s hard recovery deadline while error.recovering is STILL true ->
      // unconditionally revokes auto-switch, releases auto-mute, and returns to official!
      h.setClock(h.getClock() + 10_000)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(h.session.engine.element('official').muted).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('High #2: zero audio side effects when feature off or on manual swap / S5 quick-switch; reversible 3-layer audio & sole-track protection', async () => {
    // Part A: feature OFF -> swapRoles / setMainRole / enterCameraQuickSwitch perform ZERO engine audio writes.
    const hOff = await createHarness({
      settings: {
        autoSwitchCommentary: false,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
    })
    try {
      const muteSpy = vi.spyOn(hOff.session.engine, 'setMuted')
      const volSpy = vi.spyOn(hOff.session.engine, 'setVolume')
      hOff.session.swapRoles()
      hOff.session.setMainRole('official')
      const qsToken = hOff.session.enterCameraQuickSwitch()
      hOff.session.returnCameraQuickSwitch(qsToken)
      expect(muteSpy).not.toHaveBeenCalled()
      expect(volSpy).not.toHaveBeenCalled()
      expect(hOff.session.engine.element('official').muted).toBe(false)
      expect(hOff.session.engine.element('commentary').muted).toBe(false)
    } finally {
      hOff.session.dispose()
    }

    // Part B: sole-audible-track protection -> official audible, commentary muted -> auto-switch MUST NOT silence official!
    const hSole = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0 },
        muted: { official: false, commentary: true },
      },
    })
    try {
      hSole.setRelation('matched')
      await hSole.tick(4)
      hSole.setRelation('diverged')
      await hSole.tick(13)
      expect(hSole.session.snapshot.mainRole).toBe('commentary')
      expect(hSole.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(hSole.session.engine.element('official').muted).toBe(false)
    } finally {
      hSole.session.dispose()
    }

    // Part C: both audible -> auto-switch acquires reversible auto-mute; toggleMute('official'), switchAudioRole(), and transientMuted obey 3-layer contract!
    const hBoth = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.75, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
    })
    try {
      hBoth.setRelation('matched')
      await hBoth.tick(4)
      hBoth.setRelation('diverged')
      await hBoth.tick(13)
      expect(hBoth.session.snapshot.mainRole).toBe('commentary')
      expect(hBoth.session.snapshot.autoSwitchMutedOfficial).toBe(true)
      expect(hBoth.session.engine.element('official').muted).toBe(true)
      // Persisted settings untouched!
      expect(hBoth.session.settings.muted.official).toBe(false)
      expect(hBoth.session.settings.volume.official).toBe(0.75)

      // Pressing toggleMute('official') unmutes on FIRST press without mutating persisted settings!
      hBoth.session.toggleMute('official')
      expect(hBoth.session.flush().autoSwitchMutedOfficial).toBe(false)
      expect(hBoth.session.engine.element('official').muted).toBe(false)
      expect(hBoth.session.settings.muted.official).toBe(false)

      // Return to official & re-trigger auto-switch, then test LAN cast transientMuted('commentary', true) releases auto-mute!
      hBoth.session.setMainRole('official')
      hBoth.session.flush()
      hBoth.setRelation('matched')
      await hBoth.tick(8)
      hBoth.setRelation('diverged')
      await hBoth.tick(19) // includes 9 s ping-pong hysteresis
      expect(hBoth.session.snapshot.autoSwitchMutedOfficial).toBe(true)
      expect(hBoth.session.engine.element('official').muted).toBe(true)

      // Muting commentary transiently makes commentary inaudible -> official auto-mute MUST release immediately!
      hBoth.session.setTransientMute('commentary', true)
      expect(hBoth.session.flush().autoSwitchMutedOfficial).toBe(false)
      expect(hBoth.session.engine.element('official').muted).toBe(false)
    } finally {
      hBoth.session.dispose()
    }

    // Part D: switchAudioRole() respects 3-state transientMuted & autoSwitchMutedOfficial.
    const hSwitch = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        audioRole: 'commentary',
        volume: { official: 0.7, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
    })
    try {
      hSwitch.setRelation('matched')
      await hSwitch.tick(4)
      hSwitch.setRelation('diverged')
      await hSwitch.tick(13)
      expect(hSwitch.session.snapshot.autoSwitchMutedOfficial).toBe(true)

      // Without any transient override, switchAudioRole solos 'official'.
      expect(hSwitch.session.switchAudioRole()).toBe('official')
      expect(hSwitch.session.flush().autoSwitchMutedOfficial).toBe(false)
      expect(hSwitch.session.engine.element('official').muted).toBe(false)
      expect(hSwitch.session.engine.element('commentary').muted).toBe(true)
    } finally {
      hSwitch.session.dispose()
    }
  })

  it('Medium #3A: discards stale async checkScene replies across readiness drop, nativeSeekRevision, peerGroupRate, and crop edits', async () => {
    let pendingResolve: ((res: SceneCheckResult) => void) | null = null
    const h = await createHarness({
      settings: { autoSwitchCommentary: true },
      checkScene: () => new Promise<SceneCheckResult>(resolve => { pendingResolve = resolve }),
    })
    try {
      // Seed aligned baseline via autoSync result? Use matched synchronously first.
      const queueNext = (status: SceneRelationStatus, evidenceAt?: number) => {
        const res = pendingResolve
        pendingResolve = null
        res?.({ status, ...(evidenceAt !== undefined ? { evidenceAt } : {}) })
      }

      // Establish baseline (4 matched ticks).
      for (let i = 0; i < 4; i++) {
        await h.tick(1)
        queueNext('matched', h.getClock())
        await Promise.resolve()
      }

      // Start a diverged check, then fire a readiness drop (waiting + readyState=2) BEFORE it resolves!
      await h.tick(1)
      expect(pendingResolve).not.toBeNull()
      h.vOfficial.setReadyState(2)
      h.session.engine.element('official').dispatchEvent(new Event('waiting'))
      // Recover readyState before resolving the stale check.
      h.vOfficial.setReadyState(4)
      h.session.engine.element('official').dispatchEvent(new Event('playing'))
      // Resolve the stale pre-drop check -> MUST be discarded!
      queueNext('diverged', h.getClock() - 100)
      await Promise.resolve()
      expect(h.session.snapshot.mainRole).toBe('official')

      // Start another diverged check, bump nativeSeekRevision via native DOM 'seeking' event before resolve -> MUST be discarded!
      await h.tick(1)
      expect(pendingResolve).not.toBeNull()
      h.session.engine.element('official').dispatchEvent(new Event('seeking'))
      queueNext('diverged', h.getClock())
      await Promise.resolve()
      expect(h.session.snapshot.mainRole).toBe('official')

      // Start another diverged check, activate peerGroupRate !== 1 before resolve -> MUST be discarded!
      await h.tick(1)
      expect(pendingResolve).not.toBeNull()
      h.session.setPeerFollowRate(1.04)
      queueNext('diverged', h.getClock())
      await Promise.resolve()
      expect(h.session.snapshot.mainRole).toBe('official')
      h.session.clearPeerFollowRate()

      // Wait out post-peer-rate cooldown, start a check, mutate commentary camera crop before resolve -> MUST be discarded!
      await h.tick(6)
      await h.tick(1)
      expect(pendingResolve).not.toBeNull()
      const store = new CameraStore(null)
      setCameraStoreForTests(store)
      store.set('douyu:123456', {
        crop: { x: 0.7, y: 0.7, w: 0.25, h: 0.25 },
        window: { x: 0.02, y: 0.06, width: 0.22, radius: 10, border: 2 },
        enabled: true,
        updatedAt: 1,
      })
      queueNext('diverged', h.getClock())
      await Promise.resolve()
      expect(h.session.snapshot.mainRole).toBe('official')
    } finally {
      h.session.dispose()
    }
  })

  it('arbitrates ownership cleanly with S5 quick-switch, enhanced PiP, converged backToOfficial=true, and unloadSource', async () => {
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        autoSwitchBackToOfficial: false,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
    })
    try {
      expect(h.session.settings.autoSwitchBackToOfficial).toBe(true)
      // 1. S5 quick-switch suppresses auto-switch completely and stale return tokens cannot overwrite ownership.
      const t1 = h.session.enterCameraQuickSwitch()
      expect(t1).not.toBeNull()
      expect(h.session.flush().mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('quick-switch')
      expect(h.session.engine.element('official').muted).toBe(false)

      // While quick-switch owns mainRole, auto-switch never takes over or mutes official.
      h.setRelation('matched')
      await h.tick(10)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('quick-switch')

      // Manual takeover on SAME role ('commentary') transfers ownership to 'manual' and invalidates t1!
      h.session.setMainRole('commentary')
      expect(h.session.flush().mainRoleOwner).toBe('manual')
      expect(h.session.returnCameraQuickSwitch(t1)).toBe(false)
      expect(h.session.flush().mainRole).toBe('commentary')

      // Return to official manually, trigger auto-switch, then verify converged backToOfficial=true returns cleanly to official and releases auto-mute!
      h.session.setMainRole('official')
      h.session.flush()
      h.setRelation('matched')
      await h.tick(8)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(true)

      h.setRelation('matched')
      await h.tick(10) // past min dwell + 3 s continuous matched -> returns to official + unmutes official
      expect(h.session.flush().mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(h.session.engine.element('official').muted).toBe(false)

      // Unloading commentary while quick-switch is active explicitly settles quick-switch to official/default!
      h.session.setMainRole('official')
      const t2 = h.session.enterCameraQuickSwitch()
      expect(h.session.flush().mainRoleOwner).toBe('quick-switch')
      h.session.unloadSource('commentary')
      expect(h.session.flush().mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
      expect(h.session.returnCameraQuickSwitch(t2)).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('triggers bounded background realign on drifted recovery and cancels only its own run on manual takeover', async () => {
    let measureCalls = 0
    const measureResolvers: Array<() => void> = []
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        autoSwitchBackToOfficial: true,
        autoSyncEnabled: true,
      },
      measureFrames: async () => {
        measureCalls += 1
        await new Promise<void>(resolve => { measureResolvers.push(resolve) })
        return { samples: { official: 0, commentary: 0 }, reason: 'cancelled', message: '已取消' }
      },
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')

      // Sustained 3 s drifted triggers background auto-realign.
      h.setRelation('drifted')
      await h.tick(7)
      await Promise.resolve()
      expect(measureCalls).toBe(1)
      expect(h.session.autoSync.isRunning).toBe(true)

      // Manual takeover cancels the background realign run cleanly.
      h.session.setMainRole('official')
      measureResolvers.forEach(fn => fn())
      await vi.advanceTimersByTimeAsync(0)
      expect(h.session.autoSync.isRunning).toBe(false)
      expect(h.session.flush().mainRole).toBe('official')
    } finally {
      h.session.dispose()
    }
  })

  it('H1: revokes auto-switch past 10s deadline even when 2nd commentary remount hangs in loading, and rejects 3rd attempt across all 3 entries', async () => {
    // Part A: 2nd remount enters 'loading' and hangs past 10 s deadline -> must still revoke & return to official!
    const hHang = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      hHang.setRelation('matched')
      await hHang.tick(4)
      hHang.setRelation('diverged')
      await hHang.tick(13)
      expect(hHang.session.snapshot.mainRole).toBe('commentary')
      expect(hHang.session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(hHang.session.snapshot.autoSwitchMutedOfficial).toBe(true)

      const internal = hHang.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      const origLoad = hHang.session.engine.load.bind(hHang.session.engine)
      let revivalLoads = 0
      const releaseSecondLoads: Array<() => void> = []
      vi.spyOn(hHang.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        revivalLoads += 1
        if (revivalLoads === 1) {
          // 1st revival fails back into error.
          internal.commitRoleState('commentary', {
            ...hHang.session.engine.getState().commentary,
            descriptor: desc,
            status: 'error',
            error: { fatal: true, recovering: false, message: 'attempt 1 failed' },
          })
          internal.notify()
          return
        }
        // 2nd revival enters 'loading' and hangs past the 10 s hard deadline!
        internal.commitRoleState('commentary', {
          ...hHang.session.engine.getState().commentary,
          descriptor: desc,
          status: 'loading',
          firstFrame: false,
          error: null,
        })
        internal.notify()
        await new Promise<void>(resolve => { releaseSecondLoads.push(resolve) })
      })

      // Commentary errors at t0 with local buffer ready -> triggers 1st revival immediately.
      hHang.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      internal.commitRoleState('commentary', {
        ...hHang.session.engine.getState().commentary,
        status: 'error',
        error: { fatal: true, recovering: false, message: 'drop 1' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      expect(revivalLoads).toBe(1)
      expect(hHang.session.snapshot.mainRole).toBe('commentary')

      // Advance 5.5 s (past 5 s buffer revival cooldown) -> triggers 2nd revival which hangs in 'loading'.
      hHang.setClock(hHang.getClock() + 5_500)
      await vi.advanceTimersByTimeAsync(5_500)
      hHang.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(revivalLoads).toBe(2)
      expect(hHang.session.engine.getState().commentary.status).toBe('loading')
      expect(hHang.session.snapshot.mainRole).toBe('commentary')

      // Advance another 5 s (total 10.5 s > 10 s deadline) while commentary is STILL 'loading' ->
      // MUST revoke auto-switch and return to presentable official!
      hHang.setClock(hHang.getClock() + 5_000)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(hHang.session.snapshot.mainRole).toBe('official')
      expect(hHang.session.snapshot.mainRoleOwner).toBe('default')
      expect(hHang.session.snapshot.autoSwitchedToCommentary).toBe(false)
      expect(hHang.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(hHang.session.engine.element('official').muted).toBe(false)
      releaseSecondLoads.forEach(fn => fn())
      await vi.advanceTimersByTimeAsync(0)
    } finally {
      hHang.session.dispose()
    }

    // Part B: After 2 attempts within the same fault episode, ALL 3 entries (rotatedBufferUrl, pendingCodecFallbackRemount, maybeReviveLocalBuffer) reject a 3rd attempt!
    const hGate = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      hGate.setRelation('matched')
      await hGate.tick(4)
      hGate.setRelation('diverged')
      await hGate.tick(13)
      expect(hGate.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = hGate.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      let commentaryLoads = 0
      const origLoad = hGate.session.engine.load.bind(hGate.session.engine)
      vi.spyOn(hGate.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        commentaryLoads += 1
        internal.commitRoleState('commentary', {
          ...hGate.session.engine.getState().commentary,
          descriptor: desc,
          status: 'ready',
          firstFrame: true,
          error: null,
        })
        internal.notify()
      })

      // Fault commentary -> consume attempt #1 via rotatedBufferUrl and attempt #2 via pendingCodecFallbackRemount,
      // staying < 5 s stable so the fault episode remains active!
      internal.commitRoleState('commentary', {
        ...hGate.session.engine.getState().commentary,
        status: 'error',
        error: { fatal: true, recovering: true, message: 'fault' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)

      // Attempt #1: rotatedBufferUrl
      hGate.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 8,
        url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
        stream: { quality: '1080p', videoCodec: 'h264', audioCodec: 'aac', bufferGeneration: 2 },
      } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(1)

      // Attempt #2: codecChanged / pendingCodecFallbackRemount
      hGate.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 8,
        url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
        stream: { quality: '1080p', videoCodec: 'vp9', audioCodec: 'aac', bufferGeneration: 3 },
      } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(2)

      // 3rd attempt via rotatedBufferUrl -> REJECTED!
      hGate.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 8,
        url: 'app://app/buffer/s1/commentary/g4/index.m3u8',
        stream: { quality: '1080p', videoCodec: 'vp9', audioCodec: 'aac', bufferGeneration: 4 },
      } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(2)

      // 3rd attempt via pendingCodecFallbackRemount -> REJECTED!
      hGate.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 8,
        url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
        notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'h264' },
        stream: { quality: '1080p', videoCodec: 'h264', audioCodec: 'aac', bufferGeneration: 5 },
      } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(2)

      // 3rd attempt via maybeReviveLocalBuffer -> REJECTED and immediately revokes auto-switch back to official!
      hGate.setClock(hGate.getClock() + 5_500)
      internal.commitRoleState('commentary', {
        ...hGate.session.engine.getState().commentary,
        status: 'error',
        error: { fatal: true, recovering: false, message: 'drop 3' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(2)
      expect(hGate.session.snapshot.mainRole).toBe('official')
      expect(hGate.session.snapshot.mainRoleOwner).toBe('default')
    } finally {
      hGate.session.dispose()
    }
  })

  it('H2: releases official auto-mute immediately when commentary stalls/remounts, keeping return ownership and persisted settings intact', async () => {
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.75, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(true)
      expect(h.session.engine.element('official').muted).toBe(true)

      // Commentary stalls/buffers (readyState drops to 2 + waiting) -> official immediately unmutes!
      h.vCommentary.setReadyState(2)
      h.session.engine.element('commentary').dispatchEvent(new Event('waiting'))
      expect(h.session.flush().autoSwitchMutedOfficial).toBe(false)
      expect(h.session.engine.element('official').muted).toBe(false)
      // Persisted audio settings untouched AND auto-switch return ownership preserved!
      expect(h.session.settings.muted.official).toBe(false)
      expect(h.session.settings.volume.official).toBe(0.75)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // Commentary recovers and matches official past MIN_HOLD_MS (5 s) -> still returns cleanly to official!
      h.vCommentary.setReadyState(4)
      h.session.engine.element('commentary').dispatchEvent(new Event('playing'))
      h.setRelation('matched')
      await h.tick(12)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('M1: does not apply auto-switch recovery budget to official or when auto-switch is disabled', async () => {
    const h = await createHarness({
      settings: { autoSwitchCommentary: false },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      const internal = h.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      let officialLoads = 0
      const origLoad = h.session.engine.load.bind(h.session.engine)
      vi.spyOn(h.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'official') return origLoad(role, desc)
        officialLoads += 1
        internal.commitRoleState('official', {
          ...h.session.engine.getState().official,
          descriptor: desc,
          status: 'error',
          error: { fatal: true, recovering: false, message: 'retry failed' },
        })
        internal.notify()
      })

      h.emitBuffer({ role: 'official', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/official/g1/index.m3u8' } as unknown as BufferState)
      internal.commitRoleState('official', {
        ...h.session.engine.getState().official,
        status: 'error',
        error: { fatal: true, recovering: false, message: 'initial drop' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      expect(officialLoads).toBe(1)

      // Advance > 15 s (exceeding 10 s #4 budget) and trigger 2nd & 3rd revivals -> all succeed unthrottled!
      for (const expected of [2, 3]) {
        h.setClock(h.getClock() + 12_000)
        await vi.advanceTimersByTimeAsync(12_000)
        h.emitBuffer({ role: 'official', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/official/g1/index.m3u8' } as unknown as BufferState)
        await vi.advanceTimersByTimeAsync(0)
        expect(officialLoads).toBe(expected)
      }
    } finally {
      h.session.dispose()
    }
  })

  it('M2: fast-failing not-ready syncNow() between ticks discards in-flight checkScene while preserving auto-switch ownership', async () => {
    let pendingResolve: ((res: SceneCheckResult) => void) | null = null
    const h = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      checkScene: () => new Promise<SceneCheckResult>(resolve => { pendingResolve = resolve }),
    })
    try {
      h.emitBuffer({ role: 'official', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/official/g1/index.m3u8' } as unknown as BufferState)
      h.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      const queueNext = async (status: SceneRelationStatus, evidenceAt?: number) => {
        const res = pendingResolve
        pendingResolve = null
        res?.({ status, ...(evidenceAt !== undefined ? { evidenceAt } : {}) })
        await vi.advanceTimersByTimeAsync(0)
      }
      // Establish baseline and switch to commentary.
      for (let i = 0; i < 4; i++) {
        await h.tick(1)
        await queueNext('matched', h.getClock())
      }
      for (let i = 0; i < 13; i++) {
        await h.tick(1)
        await queueNext('diverged', h.getClock())
      }
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // Wait past MIN_HOLD_MS (5 s) while accumulating 2.5 s of matched toward 3 s return threshold.
      for (let i = 0; i < 5; i++) {
        await h.tick(1)
        await queueNext('diverged', h.getClock())
      }
      for (let i = 0; i < 5; i++) {
        await h.tick(1)
        await queueNext('matched', h.getClock())
      }
      expect(h.session.snapshot.mainRole).toBe('commentary')

      // Start the decisive 6th matched check, but BEFORE it resolves, run a fast-failing `not-ready` syncNow()
      // (both streams playable, but official buffer < 4 s -> fails immediately without changing media revisions!).
      await h.tick(1)
      expect(pendingResolve).not.toBeNull()
      h.emitBuffer({ role: 'official', state: 'ready', seconds: 1, url: 'app://app/buffer/s1/official/g1/index.m3u8' } as unknown as BufferState)
      const syncResult = await h.session.syncNow()
      expect(syncResult.failure?.kind).toBe('not-ready')

      // Resolve the pre-syncNow in-flight matched check -> MUST be discarded (no return yet), AND ownership preserved!
      await queueNext('matched', h.getClock())
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(true)

      // Subsequent fresh post-syncNow matched checks STILL reliably return to official (return ownership preserved!).
      for (let i = 0; i < 7; i++) {
        await h.tick(1)
        await queueNext('matched', h.getClock())
      }
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('M4: constructing Session and reading camera crop never writes to localStorage even with legacy RTMP keys present', async () => {
    setCameraStoreForTests(null)
    window.localStorage.setItem(CAMERA_STORAGE_KEY, JSON.stringify({
      'douyu:123456': {
        crop: { x: 0.7, y: 0.7, w: 0.25, h: 0.25 },
        window: { x: 0.02, y: 0.06, width: 0.22, radius: 10, border: 2 },
        enabled: true,
        updatedAt: 1,
      },
      'direct:rtmp://pull.example.com/live/OLD_SECRET': {
        crop: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
        window: { x: 0.02, y: 0.06, width: 0.22, radius: 10, border: 2 },
        enabled: true,
        updatedAt: 2,
      },
    }))
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const h = await createHarness({ settings: { autoSwitchCommentary: false } })
    try {
      // Constructing Session with auto-switch OFF must NEVER touch CAMERA_STORAGE_KEY in localStorage.
      expect(setItemSpy.mock.calls.filter(([k]) => k === CAMERA_STORAGE_KEY)).toHaveLength(0)

      // Even non-React readCommentaryCameraCrop must read valid rooms strictly read-only without scrubbing/writing!
      const crop = readCommentaryCameraCrop({
        owner: h.session,
        descriptor: {
          ...h.session.engine.getState().commentary.descriptor!,
          platform: 'douyu',
          sourceRoom: '123456',
        },
        danmakuRoom: null,
        playbackGeneration: 1,
      })
      expect(crop).toEqual({ x: 0.7, y: 0.7, w: 0.25, h: 0.25 })
      expect(setItemSpy.mock.calls.filter(([k]) => k === CAMERA_STORAGE_KEY)).toHaveLength(0)
      expect(window.localStorage.getItem(CAMERA_STORAGE_KEY)).toContain('OLD_SECRET')
    } finally {
      h.session.dispose()
      setItemSpy.mockRestore()
    }
  })

  it('R2-High #2: YouTube low-bitrate codec fallback shares the 2-attempt / 10s auto-switch commentary budget and rechecks deadline after resolve', async () => {
    const h = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'youtube',
        input: 'https://www.youtube.com/watch?v=demo1234567',
        videoCodec: 'av1',
        sourceQuality: '1080p60',
        bufferGeneration: 1,
      },
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = h.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      const loads: Array<{ url: string; videoCodec?: string }> = []
      const origLoad = h.session.engine.load.bind(h.session.engine)
      vi.spyOn(h.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        loads.push({ url: desc.url, videoCodec: desc.videoCodec })
        // Every AV1/VP9 remount fails immediately into error!
        internal.commitRoleState('commentary', {
          ...h.session.engine.getState().commentary,
          descriptor: desc,
          status: 'error',
          firstFrame: false,
          error: { fatal: true, recovering: false, message: 'codec decode failed' },
        })
        internal.notify()
      })

      let resolveCalls = 0
      vi.spyOn(apiClient, 'resolve').mockImplementation(async (_input, _platform, _role, _q, _a, _e, excluded) => {
        resolveCalls += 1
        const nextCodec = !excluded?.includes('vp9') ? 'vp9' : 'h264'
        return {
          ok: true,
          value: {
            ok: true,
            stream: {
              url: `app://app/buffer/s1/commentary/g${resolveCalls + 1}/index.m3u8`,
              kind: 'hls',
              label: 'YouTube',
              quality: '1080p60',
              qualities: [],
              videoCodec: nextCodec,
              audioCodec: 'aac',
              bufferGeneration: resolveCalls + 1,
            },
          },
        } as never
      })

      // Trigger attempt #1 via buffer revival (AV1 fails -> error -> finally launches verifyYoutubeCodec).
      // verifyYoutubeCodec consumes attempt #2 for VP9 -> VP9 also fails -> MUST NOT attempt 3rd remount (H.264)!
      h.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      internal.commitRoleState('commentary', {
        ...h.session.engine.getState().commentary,
        status: 'error',
        firstFrame: false,
        error: { fatal: true, recovering: false, message: 'av1 error' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(0)

      // Total remounts capped strictly at 2 (1 AV1 buffer revival + 1 VP9 fallback); NEVER a 3rd H.264 remount!
      expect(loads).toHaveLength(2)
      expect(loads[0]!.videoCodec).toBe('av1')
      expect(loads[1]!.videoCodec).toBe('vp9')
      expect(resolveCalls).toBe(1)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
    } finally {
      h.session.dispose()
    }

    // Part B: 10 s deadline expires while YouTube `apiClient.resolve` is in flight -> revokes at 10 s and late resolve aborts without remounting!
    const hDeadline = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'youtube',
        input: 'https://www.youtube.com/watch?v=demo9876543',
        videoCodec: 'av1',
        sourceQuality: '1080p60',
        bufferGeneration: 1,
      },
    })
    try {
      hDeadline.setRelation('matched')
      await hDeadline.tick(4)
      hDeadline.setRelation('diverged')
      await hDeadline.tick(13)
      expect(hDeadline.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = hDeadline.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      const loadsAfterError: string[] = []
      const origLoad = hDeadline.session.engine.load.bind(hDeadline.session.engine)
      vi.spyOn(hDeadline.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        loadsAfterError.push(desc.url)
        internal.commitRoleState('commentary', {
          ...hDeadline.session.engine.getState().commentary,
          descriptor: desc,
          status: 'error',
          firstFrame: false,
          error: { fatal: true, recovering: false, message: 'av1 error' },
        })
        internal.notify()
      })
      let finishResolve: ((value: unknown) => void) | null = null
      vi.spyOn(apiClient, 'resolve').mockImplementation(() => new Promise(resolve => { finishResolve = resolve }) as never)

      hDeadline.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      internal.commitRoleState('commentary', {
        ...hDeadline.session.engine.getState().commentary,
        status: 'error',
        firstFrame: false,
        error: { fatal: true, recovering: false, message: 'av1 error' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      expect(loadsAfterError).toHaveLength(1)
      expect(finishResolve).not.toBeNull()

      const stopBufferSpy = vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)
      stopBufferSpy.mockClear()

      // Advance past the 10 s recovery deadline while resolve is still pending -> revokes back to official!
      hDeadline.setClock(hDeadline.getClock() + 10_500)
      await vi.advanceTimersByTimeAsync(10_500)
      expect(hDeadline.session.snapshot.mainRole).toBe('official')
      expect(hDeadline.session.snapshot.mainRoleOwner).toBe('default')

      // R3-High #3 + R5-Medium #3: Producer 11 commits g2 and publishes the buffer IPC event BEFORE RPC resolves.
      hDeadline.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 8,
        url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
        stream: { quality: '1080p60', videoCodec: 'vp9', bufferGeneration: 2, producerId: 11 },
      } as unknown as BufferState)

      // Late resolve completes after deadline -> MUST abort without mounting VP9 via RPC OR via deferred IPC flush,
      // AND must stop the already-committed producer strictly by immutable producerId!
      finishResolve!({
        ok: true,
        value: {
          ok: true,
          stream: {
            url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
            kind: 'hls',
            label: 'YouTube',
            quality: '1080p60',
            qualities: [],
            videoCodec: 'vp9',
            bufferGeneration: 2,
            producerId: 11,
          },
        },
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(loadsAfterError).toHaveLength(1)
      expect(stopBufferSpy).toHaveBeenCalledWith('commentary', { expectedProducerId: 11 })

      // Out-of-order retiring event from an OLDER producer (producerId: 10 < 11) MUST NOT clear
      // the rejection record for producerId: 11!
      hDeadline.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 9,
        url: 'app://app/buffer/s1/commentary/g1/index.m3u8',
        stream: { quality: '1080p60', videoCodec: 'av1', bufferGeneration: 1, producerId: 10 },
      } as unknown as BufferState)

      // Even if rejected producer 11 internally reconnects (g2 -> g3, rotating URL & bufferGeneration!),
      // its buffer IPC event STILL carries producerId: 11 and MUST NOT clear rejection or mount g3!
      hDeadline.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 10,
        url: 'app://app/buffer/s1/commentary/g3/index.m3u8',
        stream: { quality: '1080p60', videoCodec: 'vp9', bufferGeneration: 3, producerId: 11 },
      } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(loadsAfterError).toHaveLength(1)
    } finally {
      hDeadline.session.dispose()
    }

    // Part C: `verifyInitialHevc` shares the 2-attempt / 10 s auto-switch budget (capped at 2 even though MAX_HEVC_RECOVERY_ATTEMPTS = 3).
    const hHevc = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'huya',
        input: 'https://www.huya.com/123456',
        videoCodec: 'hevc',
        sourceQuality: 'q4k',
        sourceQualities: [
          { id: 'q4k', label: '4K HEVC', height: 2160, videoCodec: 'hevc' },
          { id: 'q2k', label: '2K HEVC', height: 1440, videoCodec: 'hevc' },
          { id: 'q1080h', label: '1080p HEVC', height: 1080, videoCodec: 'hevc' },
          { id: 'q720h', label: '720p HEVC', height: 720, videoCodec: 'hevc' },
        ],
        bufferGeneration: 1,
      },
    })
    try {
      hHevc.setRelation('matched')
      await hHevc.tick(4)
      hHevc.setRelation('diverged')
      await hHevc.tick(13)
      expect(hHevc.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = hHevc.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      const hevcSwitches: string[] = []
      vi.spyOn(apiClient, 'switchQuality').mockImplementation(async (_role, target) => {
        hevcSwitches.push(target)
        return {
          ok: true,
          value: {
            ok: true,
            stream: {
              url: `app://app/buffer/s1/commentary/hevc-${hevcSwitches.length + 1}/index.m3u8`,
              kind: 'hls',
              label: 'Huya',
              quality: target,
              qualities: hHevc.session.engine.getState().commentary.descriptor?.sourceQualities ?? [],
              videoCodec: 'hevc',
              bufferGeneration: hevcSwitches.length + 1,
            },
          },
        } as never
      })
      const origLoad = hHevc.session.engine.load.bind(hHevc.session.engine)
      vi.spyOn(hHevc.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        // Simulate black-screen HEVC decode failure (`status: 'ready'` with audio, `firstFrame: false`, `videoWidth: 0`).
        internal.commitRoleState('commentary', {
          ...hHevc.session.engine.getState().commentary,
          descriptor: desc,
          status: 'ready',
          firstFrame: false,
          error: null,
        })
        internal.notify()
      })
      // Simulate black-screen HEVC on commentary (videoWidth = 0) with active local buffer and invoke verifyInitialHevc while auto-switched.
      hHevc.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      const vComm = hHevc.session.engine.element('commentary')
      Object.defineProperty(vComm, 'videoWidth', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'videoHeight', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'error', { configurable: true, get: () => ({ code: 3 }) })
      const sInternal = hHevc.session as unknown as {
        sourceGeneration: Record<SourceRole, number>
        qualityOp: Record<SourceRole, number>
        verifyInitialHevc: (r: SourceRole, g: number, op: number, d: MediaDescriptor) => Promise<void>
      }
      const desc = hHevc.session.engine.getState().commentary.descriptor!
      const verifyPromise = sInternal.verifyInitialHevc('commentary', sInternal.sourceGeneration.commentary, sInternal.qualityOp.commentary, desc)
      await vi.advanceTimersByTimeAsync(0)
      await verifyPromise

      expect(hevcSwitches).toEqual(['q2k', 'q1080h'])
      expect(hHevc.session.snapshot.mainRole).toBe('official')
      expect(hHevc.session.snapshot.mainRoleOwner).toBe('default')
    } finally {
      hHevc.session.dispose()
    }
  })

  it('R2-High #3: video-only, unselected, or unconfirmable commentary never mutes official, and losing audio releases auto-mute', async () => {
    // Part A: video-only commentary (`webkitAudioDecodedByteCount === 0`) -> NEVER mutes sole audible official!
    const hVideoOnly = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
      commentaryAudioDecodedBytes: 0,
    })
    try {
      hVideoOnly.setRelation('matched')
      await hVideoOnly.tick(4)
      hVideoOnly.setRelation('diverged')
      await hVideoOnly.tick(13)
      expect(hVideoOnly.session.snapshot.mainRole).toBe('commentary')
      expect(hVideoOnly.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(hVideoOnly.session.engine.element('official').muted).toBe(false)
    } finally {
      hVideoOnly.session.dispose()
    }

    // Part B: unconfirmable runtime (no audioTracks / webkitAudioDecodedByteCount / mozHasAudio) -> fail-closed, keep official audio!
    const hUnknown = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
      commentaryAudioDecodedBytes: null,
      commentaryAudioTracks: null,
    })
    try {
      hUnknown.setRelation('matched')
      await hUnknown.tick(4)
      hUnknown.setRelation('diverged')
      await hUnknown.tick(13)
      expect(hUnknown.session.snapshot.mainRole).toBe('commentary')
      expect(hUnknown.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(hUnknown.session.engine.element('official').muted).toBe(false)
    } finally {
      hUnknown.session.dispose()
    }

    // Part C: audio-bearing commentary acquires auto-mute, then audio track becomes deselected -> releases auto-mute immediately!
    const hDropAudio = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
      commentaryAudioDecodedBytes: 4096,
      commentaryAudioTracks: [{ enabled: true }],
    })
    try {
      hDropAudio.setRelation('matched')
      await hDropAudio.tick(4)
      hDropAudio.setRelation('diverged')
      await hDropAudio.tick(13)
      expect(hDropAudio.session.snapshot.mainRole).toBe('commentary')
      expect(hDropAudio.session.snapshot.autoSwitchMutedOfficial).toBe(true)
      expect(hDropAudio.session.engine.element('official').muted).toBe(true)

      // Deselect commentary audio track -> next observation releases official auto-mute while keeping return ownership!
      hDropAudio.vCommentary.setAudioTracks([{ enabled: false }])
      await hDropAudio.tick(1)
      expect(hDropAudio.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(hDropAudio.session.engine.element('official').muted).toBe(false)
      expect(hDropAudio.session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(hDropAudio.session.snapshot.autoSwitchedToCommentary).toBe(true)
    } finally {
      hDropAudio.session.dispose()
    }
  })

  it('R2-Medium #1: real FrameHashSampler does not commit verifiedMapping when Session rejects a stale matched reply after fast not-ready syncNow()', async () => {
    const posted: HashRequest[] = []
    const workerRef: { onmessage: ((event: MessageEvent<HashResponse>) => void) | null } = { onmessage: null }
    class ControlledWorker {
      onmessage: ((event: MessageEvent<HashResponse>) => void) | null = null
      onerror: (() => void) | null = null
      onmessageerror: (() => void) | null = null
      postMessage(msg: HashRequest) {
        posted.push(msg)
        workerRef.onmessage = this.onmessage
        if (msg.type === 'frame') {
          this.onmessage?.({
            data: { type: 'ack', id: msg.id, role: msg.role, epoch: msg.epoch, seq: msg.seq, accepted: true },
          } as MessageEvent<HashResponse>)
        }
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', ControlledWorker)
    const grabSpy = vi.spyOn(FrameGrabber.prototype, 'grabScaledAsync').mockResolvedValue({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: 100, wallTime: 0 },
    })
    let clock = 10_000
    const storageMap = new Map<string, string>([
      [SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, autoSwitchCommentary: true })],
    ])
    const bufferListeners = new Set<(state: BufferState) => void>()
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation((l) => { bufferListeners.add(l); return () => bufferListeners.delete(l) })
    vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)

    const session = new Session({
      storage: { getItem: k => storageMap.get(k) ?? null, setItem: (k, v) => void storageMap.set(k, v) },
      now: () => clock,
      monotonicNow: () => clock,
    })
    try {
      const stateMap = session.engine as unknown as { commitRoleState: (r: SourceRole, s: unknown) => void; notify: () => void }
      vi.spyOn(session.engine, 'load').mockImplementation(async (role, descriptor) => {
        stateMap.commitRoleState(role, { ...session.engine.getState()[role], descriptor, status: 'ready', error: null, firstFrame: true })
        stateMap.notify()
      })
      const vO = primePlayableVideo(session.engine.element('official'), { currentTime: 100 })
      const vC = primePlayableVideo(session.engine.element('commentary'), { currentTime: 100 })
      await session.loadSource('official', makeDescriptor('official', 'app://app/buffer/s1/official/g1/index.m3u8'))
      await session.loadSource('commentary', makeDescriptor('commentary', 'app://app/buffer/s1/commentary/g1/index.m3u8'))
      session.engine.element('official').dispatchEvent(new Event('playing'))
      session.engine.element('commentary').dispatchEvent(new Event('playing'))
      await session.setPlaying(true)
      for (const l of bufferListeners) {
        l({ role: 'official', state: 'ready', seconds: 1, url: 'app://app/buffer/s1/official/g1/index.m3u8' } as unknown as BufferState)
        l({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g1/index.m3u8' } as unknown as BufferState)
      }

      // Inject a real FrameHashSampler so Session drives deferMappingCommit end-to-end!
      const sampler = (session as unknown as { frameSampler: FrameHashSampler | null }).frameSampler
      expect(sampler).not.toBeNull()
      // Seed strictly ACKed frames on both roles at t = 10_200.
      clock = 10_200
      vO.setTime(100.2)
      vC.setTime(100.2)
      const sInternal = sampler as unknown as {
        lastAckedFrame: Record<SourceRole, unknown>
        workerGeneration: number
        historyVersion: Record<SourceRole, number>
        shortWindowVersion: Record<SourceRole, number>
      }
      for (const role of ['official', 'commentary'] as const) {
        const rev = session.engine.playbackRevisions(role)
        sInternal.lastAckedFrame[role] = {
          workerGeneration: sInternal.workerGeneration,
          seq: 1,
          capturedAt: clock,
          historyVersion: sInternal.historyVersion[role],
          shortWindowVersion: sInternal.shortWindowVersion[role],
          seekRevision: rev.seekRevision,
          nativeSeekRevision: rev.nativeSeekRevision,
          readinessDropRevision: rev.readinessDropRevision,
        }
      }

      // Tick 1: Session dispatches a real FrameHashSampler.checkScene(..., { deferMappingCommit: true }).
      clock += 500
      vO.setTime(100.7)
      vC.setTime(100.7)
      await vi.advanceTimersByTimeAsync(500)
      const firstScene = posted.filter((m): m is Extract<HashRequest, { type: 'scene' }> => m.type === 'scene')[0]
      expect(firstScene).toBeDefined()
      expect(firstScene!.verifiedMapping).toBeUndefined()

      // Before worker replies, run fast-failing `not-ready` syncNow() (official buffer 1 s < 4 s -> no media revision change, bumps Session autoSwitchEpoch!).
      const syncRes = await session.syncNow()
      expect(syncRes.failure?.kind).toBe('not-ready')

      // Now deliver a `matched` + `verifiedMapping` reply to the stale pre-syncNow scene check!
      workerRef.onmessage?.({
        data: {
          type: 'scene',
          id: firstScene!.id,
          relation: {
            status: 'matched',
            coarse: 0.05,
            detail: 0.01,
            luma: 0.01,
            liveEvidence: { officialSeq: 1, officialCapturedAt: 10_200, commentarySeq: 1, commentaryCapturedAt: 10_200 },
            verifiedMapping: { delta: 0, uncertainty: 0.15 },
          },
          historyGen: { official: 0, commentary: 0 },
        },
      } as MessageEvent<HashResponse>)
      await vi.advanceTimersByTimeAsync(0)

      // Seed fresh post-syncNow ACKed frames and let Session dispatch a 2nd scene check:
      // verifiedMapping MUST STILL be undefined because Session rejected the stale 1st check!
      clock += 500
      vO.setTime(101.2)
      vC.setTime(101.2)
      for (const role of ['official', 'commentary'] as const) {
        const rev = session.engine.playbackRevisions(role)
        sInternal.lastAckedFrame[role] = {
          workerGeneration: sInternal.workerGeneration,
          seq: 2,
          capturedAt: clock,
          historyVersion: sInternal.historyVersion[role],
          shortWindowVersion: sInternal.shortWindowVersion[role],
          seekRevision: rev.seekRevision,
          nativeSeekRevision: rev.nativeSeekRevision,
          readinessDropRevision: rev.readinessDropRevision,
        }
      }
      await vi.advanceTimersByTimeAsync(500)
      const secondScene = posted.filter((m): m is Extract<HashRequest, { type: 'scene' }> => m.type === 'scene')[1]
      expect(secondScene).toBeDefined()
      expect(secondScene!.verifiedMapping).toBeUndefined()
    } finally {
      session.dispose()
      grabSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('R2-Medium #4: loading a new commentary source while official is in error revokes auto-switch/mute yet keeps commentary as empty-fallback until official is presentable', async () => {
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      },
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(true)

      // Official enters error state (not presentable).
      const internal = h.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      internal.commitRoleState('official', {
        ...h.session.engine.getState().official,
        status: 'error',
        firstFrame: false,
        error: { fatal: true, recovering: false, message: 'official broken' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)

      // User loads a new commentary source while official is still in error ->
      // revokes auto-switch & auto-mute, yet retains commentary via empty-fallback instead of stranding on official error!
      await h.session.loadSource('commentary', makeDescriptor('commentary', 'https://example.com/commentary-new.m3u8'))
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(h.session.engine.element('official').muted).toBe(false)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('empty-fallback')

      // Once official becomes presentable again, empty-fallback returns mainRole back to official!
      internal.commitRoleState('official', {
        ...h.session.engine.getState().official,
        status: 'ready',
        firstFrame: true,
        error: null,
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
    } finally {
      h.session.dispose()
    }
  })

  it('R3-High #1: audio-only no-picture 2nd remount in ready+HAVE_FUTURE_DATA never clears 10s deadline or attempts after 3s, and revokes past 10s', async () => {
    const h = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = h.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      let commentaryLoads = 0
      const origLoad = h.session.engine.load.bind(h.session.engine)
      vi.spyOn(h.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        commentaryLoads += 1
        // 1st remount errors; 2nd remount enters ready + HAVE_FUTURE_DATA + audio bytes, but NO decoded video frames!
        if (commentaryLoads === 1) {
          internal.commitRoleState('commentary', {
            ...h.session.engine.getState().commentary,
            descriptor: desc,
            status: 'error',
            firstFrame: false,
            error: { fatal: true, recovering: true, message: 'drop 1' },
          })
        } else {
          internal.commitRoleState('commentary', {
            ...h.session.engine.getState().commentary,
            descriptor: desc,
            status: 'ready',
            firstFrame: false,
            buffering: false,
            error: null,
          })
        }
        internal.notify()
      })

      // R5-High #1: Even with non-zero metadata dimensions (1920x1080), `firstFrame === false` MUST NOT clear
      // the fault record / 10 s deadline after 3 s!
      const vComm = h.session.engine.element('commentary')
      Object.defineProperty(vComm, 'videoWidth', { configurable: true, get: () => 1920 })
      Object.defineProperty(vComm, 'videoHeight', { configurable: true, get: () => 1080 })

      // Fault commentary and trigger attempts #1 and #2 via buffer URL rotation.
      internal.commitRoleState('commentary', {
        ...h.session.engine.getState().commentary,
        status: 'error',
        firstFrame: false,
        error: { fatal: true, recovering: true, message: 'initial fault' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)

      h.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g2/index.m3u8' } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      h.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g3/index.m3u8' } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(2)
      expect(h.session.engine.getState().commentary.status).toBe('ready')

      // Advance 5 s (> 3 s stability window!) with ready+audio but NO video picture:
      // fault record MUST NOT clear, 3rd remount MUST still be rejected!
      await h.tick(10, 500, true)
      h.emitBuffer({ role: 'commentary', state: 'ready', seconds: 8, url: 'app://app/buffer/s1/commentary/g4/index.m3u8' } as unknown as BufferState)
      await vi.advanceTimersByTimeAsync(0)
      expect(commentaryLoads).toBe(2)

      // Advance past the 10 s deadline -> revokes back to official even while commentary stays ready with audio!
      await h.tick(12, 500, true)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')
      expect(h.session.snapshot.autoSwitchedToCommentary).toBe(false)
    } finally {
      h.session.dispose()
    }
  })

  it('R3-High #2: manual changeSourceQuality keeps the initial user switch yet subjects subsequent automatic HEVC/YouTube fallbacks to the shared auto-switch budget', async () => {
    // Part A: Manual Huya HEVC switch while auto-switched -> initial manual switch succeeds,
    // subsequent auto HEVC fallbacks strictly capped at 2 (never 3) and revoke back to official!
    const hHevc = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'huya',
        input: 'https://www.huya.com/654321',
        sourceQuality: 'q1080a',
        sourceQualities: [
          { id: 'q4k', label: '4K HEVC', height: 2160, videoCodec: 'hevc' },
          { id: 'q2k', label: '2K HEVC', height: 1440, videoCodec: 'hevc' },
          { id: 'q1080h', label: '1080p HEVC', height: 1080, videoCodec: 'hevc' },
          { id: 'q720h', label: '720p HEVC', height: 720, videoCodec: 'hevc' },
          { id: 'q1080a', label: '1080p AVC', height: 1080 },
        ],
        bufferGeneration: 1,
      },
    })
    try {
      hHevc.setRelation('matched')
      await hHevc.tick(4)
      hHevc.setRelation('diverged')
      await hHevc.tick(13)
      expect(hHevc.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = hHevc.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      const qualities = [
        { id: 'q4k', label: '4K HEVC', height: 2160, videoCodec: 'hevc' as const },
        { id: 'q2k', label: '2K HEVC', height: 1440, videoCodec: 'hevc' as const },
        { id: 'q1080h', label: '1080p HEVC', height: 1080, videoCodec: 'hevc' as const },
        { id: 'q720h', label: '720p HEVC', height: 720, videoCodec: 'hevc' as const },
      ]
      const switchTargets: string[] = []
      vi.spyOn(apiClient, 'switchQuality').mockImplementation(async (_role, target) => {
        switchTargets.push(target)
        return {
          ok: true,
          value: {
            ok: true,
            stream: {
              url: `app://app/buffer/s1/commentary/hevc-${switchTargets.length + 1}/index.m3u8`,
              kind: 'hls',
              label: 'Huya',
              platform: 'huya',
              quality: target,
              qualities,
              videoCodec: 'hevc',
              bufferGeneration: switchTargets.length + 1,
            },
          },
        } as never
      })
      const origLoad = hHevc.session.engine.load.bind(hHevc.session.engine)
      vi.spyOn(hHevc.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        internal.commitRoleState('commentary', {
          ...hHevc.session.engine.getState().commentary,
          descriptor: desc,
          status: 'ready',
          firstFrame: false,
          error: null,
        })
        internal.notify()
      })
      const vComm = hHevc.session.engine.element('commentary')
      Object.defineProperty(vComm, 'videoWidth', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'videoHeight', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'error', { configurable: true, get: () => ({ code: 3 }) })

      await hHevc.session.changeSourceQuality('commentary', 'q4k')
      await vi.advanceTimersByTimeAsync(0)

      // 1 manual request ('q4k') + at most 2 automatic HEVC fallbacks ('q2k', 'q1080h'); NEVER a 3rd ('q720h')!
      expect(switchTargets).toEqual(['q4k', 'q2k', 'q1080h'])
      expect(hHevc.session.snapshot.mainRole).toBe('official')
      expect(hHevc.session.snapshot.mainRoleOwner).toBe('default')
    } finally {
      hHevc.session.dispose()
    }

    // Part B: Manual YouTube quality switch mounts failing AV1 -> auto YouTube fallback hangs past 10 s deadline ->
    // revokes back to official at 10 s and rejects both late resolve and its deferred IPC buffer event!
    const hYt = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'youtube',
        input: 'https://www.youtube.com/watch?v=manualyt123',
        sourceQuality: 'q720',
        sourceQualities: [
          { id: 'q1080', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'av1' },
          { id: 'q720', label: '720p', height: 720 },
        ],
        bufferGeneration: 1,
      },
    })
    try {
      hYt.setRelation('matched')
      await hYt.tick(4)
      hYt.setRelation('diverged')
      await hYt.tick(13)
      expect(hYt.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = hYt.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      const mountedUrls: string[] = []
      const origLoad = hYt.session.engine.load.bind(hYt.session.engine)
      vi.spyOn(hYt.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        mountedUrls.push(desc.url)
        internal.commitRoleState('commentary', {
          ...hYt.session.engine.getState().commentary,
          descriptor: desc,
          status: 'error',
          firstFrame: false,
          error: { fatal: true, recovering: false, message: 'av1 decode failed' },
        })
        internal.notify()
      })
      vi.spyOn(apiClient, 'switchQuality').mockResolvedValue({
        ok: true,
        value: {
          ok: true,
          stream: {
            url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
            kind: 'hls',
            label: 'YouTube',
            platform: 'youtube',
            quality: 'q1080',
            qualities: hYt.session.engine.getState().commentary.descriptor?.sourceQualities ?? [],
            videoCodec: 'av1',
            bufferGeneration: 2,
          },
        },
      } as never)
      let finishResolve: ((value: unknown) => void) | null = null
      vi.spyOn(apiClient, 'resolve').mockImplementation(() => new Promise(resolve => { finishResolve = resolve }) as never)
      const stopBufferSpy = vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)
      stopBufferSpy.mockClear()

      const changePromise = hYt.session.changeSourceQuality('commentary', 'q1080')
      await vi.advanceTimersByTimeAsync(0)
      expect(mountedUrls).toEqual(['app://app/buffer/s1/commentary/g2/index.m3u8'])
      expect(finishResolve).not.toBeNull()

      // Advance past 10 s deadline -> revokes back to official!
      hYt.setClock(hYt.getClock() + 10_500)
      await vi.advanceTimersByTimeAsync(10_500)
      expect(hYt.session.snapshot.mainRole).toBe('official')
      expect(hYt.session.snapshot.mainRoleOwner).toBe('default')

      // Backend commits g3 and emits buffer IPC before resolve returns.
      hYt.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 8,
        url: 'app://app/buffer/s1/commentary/g3/index.m3u8',
        stream: { quality: 'q1080', videoCodec: 'vp9', bufferGeneration: 3 },
      } as unknown as BufferState)
      finishResolve!({
        ok: true,
        value: {
          ok: true,
          stream: {
            url: 'app://app/buffer/s1/commentary/g3/index.m3u8',
            kind: 'hls',
            label: 'YouTube',
            platform: 'youtube',
            quality: 'q1080',
            qualities: [],
            videoCodec: 'vp9',
            bufferGeneration: 3,
          },
        },
      })
      await changePromise
      await vi.advanceTimersByTimeAsync(0)
      expect(mountedUrls).toEqual(['app://app/buffer/s1/commentary/g2/index.m3u8'])
      expect(stopBufferSpy).toHaveBeenCalledWith('commentary', {
        expectedBufferGeneration: 3,
        expectedUrl: 'app://app/buffer/s1/commentary/g3/index.m3u8',
      })
    } finally {
      hYt.session.dispose()
    }
  })

  it('R3-High #4: releases official auto-mute immediately when HLS commentary transitions from muxed/demuxed audio to video-only or empty audioTracks despite cumulative decoded bytes', async () => {
    const origLoader = hlsLoader.load
    const hlsHandlers = new Map<string, (...args: unknown[]) => void>()
    const hlsInstances: FakeAudioHls[] = []
    class FakeAudioHls {
      levels: unknown[] = []
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      audioTracks: Array<{ id: number }> = []
      audioTrack = -1
      constructor() { hlsInstances.push(this) }
      on(event: string, listener: (...args: unknown[]) => void): void { hlsHandlers.set(event, listener) }
      loadSource(): void {}
      attachMedia(): void {}
      destroy(): void {}
    }
    const FakeHls = Object.assign(FakeAudioHls, {
      isSupported: () => true,
      Events: {
        MANIFEST_PARSED: 'manifestParsed',
        BUFFER_CREATED: 'bufferCreated',
        BUFFER_CODECS: 'bufferCodecs',
        AUDIO_TRACKS_UPDATED: 'audioTracksUpdated',
        AUDIO_TRACK_SWITCHED: 'audioTrackSwitched',
        LEVEL_LOADED: 'levelLoaded',
        FRAG_CHANGED: 'fragChanged',
        LEVEL_SWITCHING: 'levelSwitching',
        FRAG_LOADING: 'fragLoading',
        FRAG_LOADED: 'fragLoaded',
        FRAG_BUFFERED: 'fragBuffered',
        LEVEL_SWITCHED: 'levelSwitched',
        ERROR: 'error',
      },
      ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' },
    })
    hlsLoader.load = () => Promise.resolve({ default: FakeHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)

    let clock = 10_000
    let relation: SceneRelationStatus = 'matched'
    const storageMap = new Map<string, string>([
      [SETTINGS_KEY, JSON.stringify({
        ...DEFAULT_SETTINGS,
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      })],
    ])
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)

    const session = new Session({
      storage: { getItem: k => storageMap.get(k) ?? null, setItem: (k, v) => void storageMap.set(k, v) },
      now: () => clock,
      monotonicNow: () => clock,
      checkScene: async () => relation,
    })
    try {
      const vO = primePlayableVideo(session.engine.element('official'), { currentTime: 100, audioDecodedBytes: 4096 })
      const vC = primePlayableVideo(session.engine.element('commentary'), { currentTime: 100, audioDecodedBytes: 4096 })
      await session.loadSource('official', makeDescriptor('official', 'https://example.com/o.m3u8'))
      // Clear handlers before loading commentary so hlsHandlers reflects commentary's HLS attachment.
      hlsHandlers.clear()
      await session.loadSource('commentary', makeDescriptor('commentary', 'https://example.com/c.m3u8'))
      const commHls = hlsInstances.at(-1)!
      session.engine.element('official').dispatchEvent(new Event('playing'))
      session.engine.element('commentary').dispatchEvent(new Event('playing'))
      await session.setPlaying(true)
      hlsHandlers.get('bufferCreated')?.('bufferCreated', { tracks: { audiovideo: {} } })
      hlsHandlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      await vi.advanceTimersByTimeAsync(0)

      const tick = async (n: number) => {
        for (let i = 0; i < n; i++) {
          clock += 500
          vO.setTime(vO.getTime() + 0.5)
          vC.setTime(vC.getTime() + 0.5)
          await vi.advanceTimersByTimeAsync(500)
          await Promise.resolve()
        }
      }
      relation = 'matched'
      await tick(4)
      relation = 'diverged'
      await tick(13)
      expect(session.snapshot.mainRole).toBe('commentary')
      expect(session.snapshot.mainRoleOwner).toBe('auto-switch')
      expect(session.snapshot.autoSwitchMutedOfficial).toBe(true)
      expect(session.engine.element('official').muted).toBe(true)

      // 1. Mid-attachment muxed -> video-only BUFFER_CODECS (stale `tracks.audiovideo` & decoded bytes remain) ->
      // immediately releases official auto-mute while keeping return ownership!
      hlsHandlers.get('bufferCodecs')?.('bufferCodecs', { video: {}, tracks: { video: {}, audiovideo: {} } })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(session.engine.element('official').muted).toBe(false)
      expect(session.snapshot.mainRoleOwner).toBe('auto-switch')

      // 2. Main track had muxed audio -> switch to external track -> switch BACK to main track (`url: ''`):
      // MUST immediately invalidate old mainStreamHasAudio on SWITCHING/SWITCHED BEFORE any new BUFFER_CODECS!
      hlsHandlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      commHls.audioTracks = [{ id: 0, url: 'https://example.com/audio.m3u8' } as unknown as { id: number }, { id: 1, url: '' } as unknown as { id: number }]
      commHls.audioTrack = 0
      hlsHandlers.get('audioTracksUpdated')?.('audioTracksUpdated', { audioTracks: commHls.audioTracks })
      hlsHandlers.get('bufferCodecs')?.('bufferCodecs', { audio: {}, tracks: { video: {}, audio: {} } })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.hasActiveAudioTrack('commentary')).toBe(true)

      commHls.audioTrack = 1
      hlsHandlers.get('audioTrackSwitched')?.('audioTrackSwitched', { id: 1, url: '' })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.hasActiveAudioTrack('commentary')).toBe(false)
      expect(session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(session.engine.element('official').muted).toBe(false)
      hlsHandlers.get('bufferCodecs')?.('bufferCodecs', { video: {}, tracks: { video: {}, audio: {} } })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.hasActiveAudioTrack('commentary')).toBe(false)
      expect(session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(session.engine.element('official').muted).toBe(false)

      // 3. Re-enter external audio then remove all external tracks -> remains unmuted!
      commHls.audioTrack = 0
      hlsHandlers.get('audioTrackSwitched')?.('audioTrackSwitched', { id: 0, url: 'https://example.com/audio.m3u8' })
      hlsHandlers.get('bufferCodecs')?.('bufferCodecs', { audio: {}, tracks: { video: {}, audio: {} } })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.hasActiveAudioTrack('commentary')).toBe(true)
      commHls.audioTracks = []
      commHls.audioTrack = -1
      hlsHandlers.get('audioTracksUpdated')?.('audioTracksUpdated', { audioTracks: [] })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.hasActiveAudioTrack('commentary')).toBe(false)
      expect(session.snapshot.autoSwitchMutedOfficial).toBe(false)
      expect(session.engine.element('official').muted).toBe(false)
    } finally {
      session.dispose()
      hlsLoader.load = origLoader
    }
  })

  it('R4-High #2: manual changeSourceQuality whose initial RPC crosses an existing 10s deadline still blocks subsequent automatic HEVC/YouTube fallbacks', async () => {
    const h = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'huya',
        input: 'https://www.huya.com/888888',
        sourceQuality: 'q1080a',
        sourceQualities: [
          { id: 'q4k', label: '4K HEVC', height: 2160, videoCodec: 'hevc' },
          { id: 'q2k', label: '2K HEVC', height: 1440, videoCodec: 'hevc' },
          { id: 'q1080a', label: '1080p AVC', height: 1080 },
        ],
        bufferGeneration: 1,
      },
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      const internal = h.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      // Seed an existing commentary fault so the 10 s deadline timer is ticking BEFORE the user clicks quality switch!
      internal.commitRoleState('commentary', {
        ...h.session.engine.getState().commentary,
        status: 'error',
        firstFrame: false,
        error: { fatal: true, recovering: true, message: 'pre-existing fault' },
      })
      internal.notify()
      await vi.advanceTimersByTimeAsync(0)

      const switchCalls: string[] = []
      let finishManualSwitch: ((value: unknown) => void) | null = null
      vi.spyOn(apiClient, 'switchQuality').mockImplementation((_role, target) => {
        switchCalls.push(target)
        if (switchCalls.length === 1) {
          return new Promise(resolve => { finishManualSwitch = resolve }) as never
        }
        return Promise.resolve({ ok: false, message: 'should not be called' }) as never
      })
      const origLoad = h.session.engine.load.bind(h.session.engine)
      vi.spyOn(h.session.engine, 'load').mockImplementation(async (role, desc) => {
        if (role !== 'commentary') return origLoad(role, desc)
        internal.commitRoleState('commentary', {
          ...h.session.engine.getState().commentary,
          descriptor: desc,
          status: 'ready',
          firstFrame: false,
          error: null,
        })
        internal.notify()
      })
      const vComm = h.session.engine.element('commentary')
      Object.defineProperty(vComm, 'videoWidth', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'videoHeight', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'error', { configurable: true, get: () => ({ code: 3 }) })

      // User starts manual switch to q4k; while awaiting its RPC, the pre-existing 10 s deadline expires!
      const changePromise = h.session.changeSourceQuality('commentary', 'q4k')
      await vi.advanceTimersByTimeAsync(0)
      expect(switchCalls).toEqual(['q4k'])
      h.setClock(h.getClock() + 10_500)
      await vi.advanceTimersByTimeAsync(10_500)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')

      // Manual RPC finally returns black-screen q4k HEVC -> initial manual request itself mounts,
      // yet ZERO subsequent automatic HEVC fallback RPCs may be issued!
      finishManualSwitch!({
        ok: true,
        value: {
          ok: true,
          stream: {
            url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
            kind: 'hls',
            label: 'Huya',
            platform: 'huya',
            quality: 'q4k',
            qualities: h.session.engine.getState().commentary.descriptor?.sourceQualities ?? [],
            videoCodec: 'hevc',
            bufferGeneration: 2,
          },
        },
      })
      await changePromise
      await vi.advanceTimersByTimeAsync(0)
      expect(switchCalls).toEqual(['q4k'])
    } finally {
      h.session.dispose()
    }
  })

  it('R4-Medium #4 + R5-Medium #3: late staged HEVC fallback returning the original healthy producer (even after g1->g2 reconnect) ignores the response without clearing buffer state or calling stopBuffer', async () => {
    const h = await createHarness({
      settings: { autoSwitchCommentary: true },
      officialUrl: 'app://app/buffer/s1/official/g1/index.m3u8',
      commentaryUrl: 'app://app/buffer/s1/commentary/g1/index.m3u8',
      commentaryDescriptor: {
        platform: 'huya',
        input: 'https://www.huya.com/777777',
        videoCodec: 'hevc',
        sourceQuality: 'q4k',
        sourceQualities: [
          { id: 'q4k', label: '4K HEVC', height: 2160, videoCodec: 'hevc' },
          { id: 'q2k', label: '2K HEVC', height: 1440, videoCodec: 'hevc' },
        ],
        bufferGeneration: 1,
        producerId: 10,
      },
    })
    try {
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      h.emitBuffer({
        role: 'commentary',
        state: 'ready',
        seconds: 12,
        url: 'app://app/buffer/s1/commentary/g1/index.m3u8',
        stream: { quality: 'q4k', videoCodec: 'hevc', bufferGeneration: 1, producerId: 10 },
      } as unknown as BufferState)

      let finishSwitch: ((value: unknown) => void) | null = null
      vi.spyOn(apiClient, 'switchQuality').mockImplementation(() => new Promise(resolve => { finishSwitch = resolve }) as never)
      const stopBufferSpy = vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)
      stopBufferSpy.mockClear()

      const internal = h.session.engine as unknown as {
        commitRoleState: (r: SourceRole, s: unknown) => void
        notify: () => void
      }
      internal.commitRoleState('commentary', {
        ...h.session.engine.getState().commentary,
        firstFrame: false,
      })
      internal.notify()
      const vComm = h.session.engine.element('commentary')
      Object.defineProperty(vComm, 'videoWidth', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'videoHeight', { configurable: true, get: () => 0 })
      Object.defineProperty(vComm, 'error', { configurable: true, get: () => ({ code: 3 }) })
      const sInternal = h.session as unknown as {
        sourceGeneration: Record<SourceRole, number>
        qualityOp: Record<SourceRole, number>
        verifyInitialHevc: (r: SourceRole, g: number, op: number, d: MediaDescriptor) => Promise<void>
      }
      const desc = h.session.engine.getState().commentary.descriptor!
      const verifyPromise = sInternal.verifyInitialHevc('commentary', sInternal.sourceGeneration.commentary, sInternal.qualityOp.commentary, desc)
      await vi.advanceTimersByTimeAsync(0)
      expect(finishSwitch).not.toBeNull()

      // Deadline expires while staged fallback switchQuality is in flight -> revokes back to official.
      h.setClock(h.getClock() + 10_500)
      await vi.advanceTimersByTimeAsync(10_500)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')

      // Backend staged refusal preserved the original healthy producer (producerId: 10),
      // even though that producer internally reconnected and rotated g1 -> g2!
      finishSwitch!({
        ok: true,
        value: {
          ok: true,
          stream: {
            url: 'app://app/buffer/s1/commentary/g2/index.m3u8',
            kind: 'hls',
            label: 'Huya',
            quality: 'q4k',
            qualities: desc.sourceQualities ?? [],
            videoCodec: 'hevc',
            bufferGeneration: 2,
            producerId: 10,
          },
        },
      })
      await verifyPromise
      await vi.advanceTimersByTimeAsync(0)

      // MUST recognize same producerId: 10 -> MUST NOT call stopBuffer or wipe the preserved buffer state!
      expect(stopBufferSpy).not.toHaveBeenCalled()
      expect(h.session.snapshot.buffers.commentary?.url).toBe('app://app/buffer/s1/commentary/g1/index.m3u8')
    } finally {
      h.session.dispose()
    }
  })

  it('revokes auto-switch when fatal MEDIA_ERROR recoverMediaError() resumes audio-only black screen without a fresh decoded frame', async () => {
    const originalLoad = hlsLoader.load
    const hlsByUrl: Record<string, Map<string, (...args: unknown[]) => void>> = {}
    class MediaResetHls {
      static isSupported = () => true
      static Events = {
        MANIFEST_PARSED: 'manifestParsed',
        BUFFER_RESET: 'bufferReset',
        BUFFER_CREATED: 'bufferCreated',
        BUFFER_CODECS: 'bufferCodecs',
        AUDIO_TRACKS_UPDATED: 'audioTracksUpdated',
        AUDIO_TRACK_SWITCHING: 'audioTrackSwitching',
        AUDIO_TRACK_SWITCHED: 'audioTrackSwitched',
        LEVEL_LOADED: 'levelLoaded',
        FRAG_CHANGED: 'fragChanged',
        LEVEL_SWITCHING: 'levelSwitching',
        FRAG_LOADING: 'fragLoading',
        FRAG_LOADED: 'fragLoaded',
        FRAG_BUFFERED: 'fragBuffered',
        LEVEL_SWITCHED: 'levelSwitched',
        ERROR: 'error',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      levels: unknown[] = []
      autoLevelEnabled = true
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      recoverMediaError = vi.fn()
      private handlers = new Map<string, (...args: unknown[]) => void>()
      on(event: string, listener: (...args: unknown[]) => void): void { this.handlers.set(event, listener) }
      loadSource(url: string): void { hlsByUrl[url] = this.handlers }
      attachMedia(): void {}
      destroy(): void {}
    }
    hlsLoader.load = () => Promise.resolve({ default: MediaResetHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)

    let clock = 10_000
    let relation: SceneRelationStatus = 'matched'
    const storageMap = new Map<string, string>([
      [SETTINGS_KEY, JSON.stringify({
        ...DEFAULT_SETTINGS,
        autoSwitchCommentary: true,
        volume: { official: 0.8, commentary: 0.9 },
        muted: { official: false, commentary: false },
      })],
    ])
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation(() => () => {})
    vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: undefined } as never)

    const session = new Session({
      storage: { getItem: k => storageMap.get(k) ?? null, setItem: (k, v) => void storageMap.set(k, v) },
      now: () => clock,
      monotonicNow: () => clock,
      checkScene: async () => relation,
    })
    const tick = async (count: number) => {
      for (let i = 0; i < count; i++) {
        clock += 500
        vOfficial.setTime(vOfficial.getTime() + 0.5)
        vCommentary.setTime(vCommentary.getTime() + 0.5)
        await vi.advanceTimersByTimeAsync(500)
        await Promise.resolve()
      }
    }
    const vOfficial = primePlayableVideo(session.engine.element('official'), { currentTime: 100 })
    const vCommentary = primePlayableVideo(session.engine.element('commentary'), { currentTime: 100 })
    try {
      await session.loadSource('official', makeDescriptor('official', 'https://example.com/off-reset.m3u8'))
      await session.loadSource('commentary', makeDescriptor('commentary', 'https://example.com/comm-reset.m3u8'))
      session.engine.element('official').dispatchEvent(new Event('loadeddata'))
      session.engine.element('official').dispatchEvent(new Event('playing'))
      const commEl = session.engine.element('commentary')
      commEl.dispatchEvent(new Event('loadeddata'))
      commEl.dispatchEvent(new Event('playing'))
      await session.setPlaying(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.getState().commentary.firstFrame).toBe(true)

      relation = 'matched'
      await tick(4)
      relation = 'diverged'
      await tick(13)
      expect(session.snapshot.mainRole).toBe('commentary')
      expect(session.snapshot.mainRoleOwner).toBe('auto-switch')

      // Fatal MEDIA_ERROR triggers hls.recoverMediaError() -> resets `firstFrame` to false.
      const commHandlers = hlsByUrl['https://example.com/comm-reset.m3u8']
      expect(commHandlers).toBeDefined()
      commHandlers!.get('error')?.('error', { fatal: true, type: 'mediaError', details: 'bufferAppendError' })
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.getState().commentary.status).toBe('error')
      expect(session.engine.getState().commentary.firstFrame).toBe(false)

      // Recovered MediaSource fires `canplay` (audio-only black screen, NO fresh video frame!).
      commEl.dispatchEvent(new Event('canplay'))
      await vi.advanceTimersByTimeAsync(0)
      expect(session.engine.getState().commentary.status).toBe('ready')
      expect(session.engine.getState().commentary.firstFrame).toBe(false)

      // Because no fresh video frame was decoded after recoverMediaError(), commentary is NOT considered
      // recovered and auto-switch MUST revoke back to official once the 10 s recovery deadline elapses.
      clock += 10_500
      await vi.advanceTimersByTimeAsync(10_500)
      expect(session.snapshot.mainRole).toBe('official')
      expect(session.snapshot.mainRoleOwner).toBe('default')
    } finally {
      session.dispose()
      hlsLoader.load = originalLoad
    }
  })

  it('applies preset and custom sensitivity timing/thresholds and discards stale in-flight scene checks without losing ownership', async () => {
    let pendingResolve: ((rel: SceneCheckResult) => void) | null = null
    const seenSensitivities: Array<number | undefined> = []
    let immediateRelation: SceneRelationStatus = 'matched'
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        autoSwitchBackToOfficial: true,
        autoSwitchSensitivity: { preset: 'sensitive', visual: 85, divergeSeconds: 2.5, recoverSeconds: 1.5 },
      },
      checkScene: (_offset, options) => {
        seenSensitivities.push(options?.sensitivity)
        if (pendingResolve !== null) {
          throw new Error('unexpected overlapping checkScene')
        }
        if (immediateRelation === 'uncertain') {
          return new Promise<SceneCheckResult>(resolve => { pendingResolve = resolve })
        }
        return Promise.resolve({ status: immediateRelation })
      },
    })
    try {
      // 1. Sensitive preset sends visual = 75 and switches after 3 s (7 ticks: anchor at 0 + 6 * 500 ms = 3000 ms).
      immediateRelation = 'matched'
      await h.tick(4)
      expect(seenSensitivities.at(-1)).toBe(75)

      immediateRelation = 'diverged'
      await h.tick(6)
      expect(h.session.snapshot.mainRole).toBe('official')
      await h.tick(1)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      // 2. While auto-switched on commentary, start an in-flight checkScene then switch to custom (visual 85, diverge 2.5 s, recover 1.5 s).
      // The stale in-flight reply MUST be discarded, while active auto-switch ownership is preserved!
      immediateRelation = 'uncertain'
      await h.tick(1)
      expect(pendingResolve).not.toBeNull()
      h.session.updateSettings({ autoSwitchSensitivity: { preset: 'custom' } })
      expect(h.session.settings.autoSwitchSensitivity).toEqual({
        preset: 'custom',
        visual: 85,
        divergeSeconds: 2.5,
        recoverSeconds: 1.5,
      })
      const resolveStale = pendingResolve!
      pendingResolve = null
      resolveStale({ status: 'matched' })
      await Promise.resolve()
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.mainRoleOwner).toBe('auto-switch')

      // 3. After dwell + 1.5 s continuous matched under custom timing (visual 85), auto-switch returns to official cleanly.
      immediateRelation = 'matched'
      await h.tick(8)
      expect(seenSensitivities.at(-1)).toBe(85)
      expect(h.session.snapshot.mainRole).toBe('official')
      expect(h.session.snapshot.mainRoleOwner).toBe('default')

      // 4. Switching to conservative and back to custom preserves the custom fine-tuning parameters.
      h.session.updateSettings({ autoSwitchSensitivity: { preset: 'conservative' } })
      expect(h.session.settings.autoSwitchSensitivity).toEqual({
        preset: 'conservative',
        visual: 85,
        divergeSeconds: 2.5,
        recoverSeconds: 1.5,
      })
      h.session.updateSettings({ autoSwitchSensitivity: { preset: 'custom' } })
      expect(h.session.settings.autoSwitchSensitivity).toEqual({
        preset: 'custom',
        visual: 85,
        divergeSeconds: 2.5,
        recoverSeconds: 1.5,
      })
    } finally {
      h.session.dispose()
    }
  })

  it('preserves autoSwitchMutedOfficial while commentary is paused by Pause-to-Rewind and after resume, but still releases on real commentary error', async () => {
    let holdObserved = false
    let resumeOfficialMutedDuringHold: boolean | null = null
    let autoSwitchMutedDuringHold: boolean | null = null
    let gapSeconds = -1.2 // commentary ahead of official by 1.2s -> Pause-to-Rewind pauses commentary!
    const h = await createHarness({
      settings: {
        autoSwitchCommentary: true,
        autoSwitchBackToOfficial: true,
        volume: { official: 0.7, commentary: 1 },
        muted: { official: false, commentary: false },
      },
      measureFrames: async req => {
        const residual = req.fresh ? 0 : gapSeconds
        const total = req.appliedOffsetSeconds + residual
        return {
          samples: { official: 24, commentary: 24 },
          estimate: {
            status: 'ok',
            residualSeconds: residual,
            totalOffsetSeconds: total,
            direction: total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.96,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 24,
            commentaryEvents: 24,
          },
        }
      },
    })
    try {
      // Trigger auto-switch to commentary so autoSwitchMutedOfficial becomes true.
      h.setRelation('matched')
      await h.tick(4)
      h.setRelation('diverged')
      await h.tick(13)
      expect(h.session.snapshot.mainRole).toBe('commentary')
      expect(h.session.snapshot.autoSwitchMutedOfficial).toBe(true)
      expect(h.session.engine.element('official').muted).toBe(true)

      // Drive AutoSyncController sleep to advance only unpaused elements while inspecting mute state mid-hold.
      vi.spyOn(h.session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
        h.setClock(h.getClock() + ms)
        if (!h.session.engine.element('official').paused) h.vOfficial.setTime(h.vOfficial.getTime() + ms / 1000)
        if (!h.session.engine.element('commentary').paused) h.vCommentary.setTime(h.vCommentary.getTime() + ms / 1000)
        if (h.session.flush().autoSync.holdingRole === 'commentary' && !holdObserved) {
          holdObserved = true
          autoSwitchMutedDuringHold = h.session.flush().autoSwitchMutedOfficial
          resumeOfficialMutedDuringHold = h.session.engine.element('official').muted
          // Trigger an engine notification mid-hold to force reconcileAutoSwitchMute().
          h.session.engine.element('commentary').dispatchEvent(new Event('pause'))
          expect(h.session.flush().autoSwitchMutedOfficial).toBe(true)
          expect(h.session.engine.element('official').muted).toBe(true)
        }
      })

      const result = await h.session.syncNow()
      expect(result.phase, JSON.stringify(result)).toBe('done')
      expect(holdObserved).toBe(true)
      expect(autoSwitchMutedDuringHold).toBe(true)
      expect(resumeOfficialMutedDuringHold).toBe(true)
      // Auto-switch mute ownership remains intact after commentary resumes!
      expect(h.session.flush().autoSwitchMutedOfficial).toBe(true)
      expect(h.session.engine.element('official').muted).toBe(true)

      // Now verify a REAL commentary error mid-hold STILL releases autoSwitchMutedOfficial.
      gapSeconds = -1.2
      let errorInjected = false
      vi.spyOn(h.session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
        h.setClock(h.getClock() + ms)
        if (!h.session.engine.element('official').paused) h.vOfficial.setTime(h.vOfficial.getTime() + ms / 1000)
        if (!h.session.engine.element('commentary').paused) h.vCommentary.setTime(h.vCommentary.getTime() + ms / 1000)
        if (h.session.flush().autoSync.holdingRole === 'commentary' && !errorInjected) {
          errorInjected = true
          const internal = h.session.engine as unknown as { commitRoleState: (r: SourceRole, s: unknown) => void; notify: () => void }
          internal.commitRoleState('commentary', {
            ...h.session.engine.getState().commentary,
            status: 'error',
            error: 'fatal error',
          })
          internal.notify()
        }
      })
      await h.session.syncNow()
      expect(errorInjected).toBe(true)
      expect(h.session.flush().autoSwitchMutedOfficial).toBe(false)
      expect(h.session.engine.element('official').muted).toBe(false)
    } finally {
      h.session.dispose()
    }
  })
})
