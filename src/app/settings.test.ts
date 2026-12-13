/**
 * Settings tests, aimed at one property: a stored blob can never stop the app.
 *
 * `mergeSettings` is the only door into persisted state, and everything reaching it is
 * untrusted — written by an older build, hand-edited, truncated by a full quota. So the
 * tests feed it wrong types and out-of-range numbers rather than well-formed settings,
 * and check the field it *should* have kept survives alongside the ones it repaired.
 */

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  loadSettings,
  mergeSettings,
  saveSettings,
  youtubeResolveQuality,
  type SettingsStorage,
} from './settings'

/** An in-memory Storage stand-in, so nothing here depends on jsdom's localStorage. */
function fakeStorage(initial?: string): SettingsStorage & { value: string | null } {
  return {
    value: initial ?? null,
    getItem(key: string) {
      return key === SETTINGS_KEY ? this.value : null
    },
    setItem(key: string, next: string) {
      if (key === SETTINGS_KEY) this.value = next
    },
  }
}

describe('mergeSettings', () => {
  it('uses all of the default player shortcuts including audio controls and reload', () => {
    expect(loadSettings(fakeStorage()).shortcuts).toEqual({
      togglePlayback: ['Space'], seekBack: ['ArrowLeft'], seekForward: ['ArrowRight'],
      nudgeBack: ['Comma', 'BracketLeft'], nudgeForward: ['Period', 'BracketRight'],
      autoAlign: ['KeyA'], reloadMain: ['KeyR'],
      toggleOfficialMute: ['Digit1'], toggleCommentaryMute: ['Digit2'], switchAudioSource: ['KeyS'],
      toggleDanmaku: ['KeyD'], toggleSidebar: ['KeyC'], quickDanmaku: ['KeyT'], openSearch: [], toggleFullscreen: ['KeyF'],
    })
  })

  it('merges legacy shortcut blobs without stealing keys already claimed by the user', () => {
    const legacy = {
      togglePlayback: ['Space'], seekBack: ['ArrowLeft'], seekForward: ['ArrowRight'],
      nudgeBack: ['Comma', 'BracketLeft'], nudgeForward: ['Period', 'BracketRight'],
      autoAlign: ['KeyA'], toggleDanmaku: ['Digit1'], toggleSidebar: ['KeyC'], toggleFullscreen: ['KeyS'],
    }
    expect(mergeSettings({ shortcuts: legacy }).shortcuts).toEqual({
      ...legacy,
      reloadMain: ['KeyR'],
      toggleOfficialMute: [],
      toggleCommentaryMute: ['Digit2'],
      switchAudioSource: [],
      quickDanmaku: ['KeyT'],
      openSearch: [],
    })
    const legacyUsingR = { ...legacy, toggleDanmaku: ['KeyR'] }
    expect(mergeSettings({ shortcuts: legacyUsingR }).shortcuts.reloadMain).toEqual([])
    const legacyUsingT = { ...legacy, toggleDanmaku: ['KeyT'] }
    expect(mergeSettings({ shortcuts: legacyUsingT }).shortcuts.quickDanmaku).toEqual([])
    const unmodifiedLegacy = { ...legacy, toggleDanmaku: ['KeyD'], toggleFullscreen: ['KeyF'] }
    expect(mergeSettings({ shortcuts: unmodifiedLegacy }).shortcuts).toEqual(DEFAULT_SETTINGS.shortcuts)
  })

  it('round-trips custom and empty shortcut bindings and the shortcuts master toggle', () => {
    const storage = fakeStorage()
    const shortcuts = {
      ...DEFAULT_SETTINGS.shortcuts,
      togglePlayback: ['KeyP', 'Numpad0'],
      toggleOfficialMute: ['Numpad1', 'KeyM'],
      toggleCommentaryMute: [],
      switchAudioSource: ['KeyQ'],
      toggleDanmaku: [],
    }
    expect(loadSettings(storage).shortcutsEnabled).toBe(true)
    saveSettings({ ...DEFAULT_SETTINGS, shortcutsEnabled: false, shortcuts }, storage)
    expect(loadSettings(storage)).toMatchObject({ shortcutsEnabled: false, shortcuts })
    for (const invalid of [null, 'false', 0, {}, []]) {
      expect(mergeSettings({ shortcutsEnabled: invalid }).shortcutsEnabled).toBe(true)
    }
  })

  it('falls back for malformed shortcuts without creating duplicate ownership', () => {
    for (const toggleDanmaku of [null, 'KeyD', [5], ['Unidentified'], ['KeyAA'], ['Ctrl+KeyD'],
      ['Escape'], ['Tab'], ['Enter'], ['NumpadEnter'], ['ShiftLeft'], ['AltRight'], ['ControlLeft'], ['MetaRight'],
      ['KeyJ', 'KeyJ'], ['KeyJ', 'KeyK', 'KeyL']]) {
      const storage = fakeStorage(JSON.stringify({ shortcuts: { toggleDanmaku, seekForward: ['KeyV'], unknown: ['KeyG'] } }))
      expect(loadSettings(storage).shortcuts).toEqual({ ...DEFAULT_SETTINGS.shortcuts, seekForward: ['KeyV'] })
    }
    expect(mergeSettings({ shortcuts: { seekBack: ['KeyJ'], seekForward: ['KeyJ'], toggleDanmaku: ['KeyA'] } }).shortcuts)
      .toEqual({ ...DEFAULT_SETTINGS.shortcuts, seekBack: ['KeyJ'], toggleDanmaku: ['KeyA'], autoAlign: [] })
  })

  it('drops removed basicRecognitionPanelVisible and normalizes any saved recognition mode to frame-hash', () => {
    expect(DEFAULT_SETTINGS.recognitionMode).toBe('frame-hash')
    expect(mergeSettings({ basicRecognitionPanelVisible: true })).not.toHaveProperty('basicRecognitionPanelVisible')
    expect(mergeSettings({ recognitionMode: 'basic' }).recognitionMode).toBe('frame-hash')
    expect(mergeSettings({ recognitionMode: 'style-pack' }).recognitionMode).toBe('frame-hash')
  })
  it('defaults silent seekThresholdSeconds to 0.5 s while capping legacy wider thresholds at 2 s', () => {
    expect(DEFAULT_SETTINGS.seekThresholdSeconds).toBe(0.5)
    expect(mergeSettings({}).seekThresholdSeconds).toBe(0.5)
    expect(mergeSettings({ seekThresholdSeconds: 'bad' }).seekThresholdSeconds).toBe(0.5)
    expect(mergeSettings({ seekThresholdSeconds: 0.1 }).seekThresholdSeconds).toBe(0.2)
    expect(mergeSettings({ seekThresholdSeconds: 5 }).seekThresholdSeconds).toBe(2)
    for (const threshold of [0.5, 1, 1.5, 2]) {
      expect(mergeSettings({ seekThresholdSeconds: threshold }).seekThresholdSeconds).toBe(threshold)
    }
  })

  it('round-trips valid source memories and ignores malformed saved caches', () => {
    const memory = { key: 'clock-v1:youtube:1234567890abcdef', roi: { x: .4, y: .02, w: .2, h: .1 }, aspectRatio: 16 / 9, updatedAt: 1000 }
    const stored = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, basicClockMemory: [memory] }, stored)
    expect(loadSettings(stored).basicClockMemory).toEqual([memory])
    for (const invalid of [null, {}, 'clock', [{ ...memory, roi: { ...memory.roi, w: -1 } }], [{ ...memory, key: 'https://example.test/?token=secret' }]]) {
      expect(mergeSettings({ basicClockMemory: invalid }).basicClockMemory).toEqual([])
    }
  })

  it('migrates the official crop while discarding the old user-editable search interval', () => {
    const roi = { x: .42, y: .04, w: .16, h: .13 }
    const other = { x: .2, y: .1, w: .3, h: .2 }
    expect(mergeSettings({ basicClockRois: { official: roi, commentary: other } }).basicClockRoi).toEqual(roi)
    expect(mergeSettings({ basicClockRois: { commentary: other } }).basicClockRoi).toEqual(other)
    expect(mergeSettings({ basicClockRoi: null, basicClockRois: { official: roi } }).basicClockRoi).toBeNull()
    for (const invalid of [null, [], 'clock', { ...roi, x: -1 }, { ...roi, w: 0 }, { ...roi, h: Infinity }, { ...roi, x: .99 }]) {
      expect(mergeSettings({ basicClockRoi: invalid }).basicClockRoi).toBeNull()
      expect(mergeSettings({ basicClockSearchRoi: invalid })).not.toHaveProperty('basicClockSearchRoi')
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, basicClockRoi: roi }, storage)
    expect(loadSettings(storage)).toMatchObject({ basicClockRoi: roi })
    expect(mergeSettings({ basicClockSearchRoi: other })).not.toHaveProperty('basicClockSearchRoi')
  })

  it('normalizes legacy and malformed recognition modes to frame-hash', () => {
    expect(mergeSettings({ profileId: 'cs2/iem' })).not.toHaveProperty('profileId')
    expect(mergeSettings({ recognitionMode: 'style-pack' }).recognitionMode).toBe('frame-hash')
    expect(mergeSettings({ recognitionMode: 'basic' }).recognitionMode).toBe('frame-hash')
    expect(mergeSettings({ recognitionMode: 'frame-hash' }).recognitionMode).toBe('frame-hash')
    for (const recognitionMode of [null, true, 'automatic', {}, []]) {
      expect(mergeSettings({ recognitionMode }).recognitionMode).toBe('frame-hash')
    }
  })

  it('normalizes the camera upscaler without breaking older settings', () => {
    expect(DEFAULT_SETTINGS.cameraUpscale).toBe('off')
    expect(mergeSettings({ volume: { commentary: 0.4 } }).cameraUpscale).toBe('off')
    for (const tier of ['off', 'performance', 'quality'] as const) {
      expect(mergeSettings({ cameraUpscale: tier }).cameraUpscale).toBe(tier)
    }
    for (const value of [null, true, 4, 'auto', {}, []]) {
      expect(mergeSettings({ cameraUpscale: value }).cameraUpscale).toBe('off')
    }
  })

  it('floats danmaku above the camera overlay by default and persists explicit toggles', () => {
    expect(DEFAULT_SETTINGS.danmaku.danmakuOverCamera).toBe(true)
    expect(mergeSettings({}).danmaku.danmakuOverCamera).toBe(true)
    expect(mergeSettings({ danmaku: { danmakuOverCamera: false } }).danmaku.danmakuOverCamera).toBe(false)
    for (const invalid of [null, 'false', 0, {}, []]) {
      expect(mergeSettings({ danmaku: { danmakuOverCamera: invalid } }).danmaku.danmakuOverCamera).toBe(true)
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, danmaku: { ...DEFAULT_SETTINGS.danmaku, danmakuOverCamera: false } }, storage)
    expect(loadSettings(storage).danmaku.danmakuOverCamera).toBe(false)
  })

  it('enables danmaku hover pause by default and persists explicit toggles', () => {
    expect(DEFAULT_SETTINGS.danmaku.hoverPause).toBe(true)
    expect(mergeSettings({}).danmaku.hoverPause).toBe(true)
    expect(mergeSettings({ danmaku: { enabled: true } }).danmaku.hoverPause).toBe(true)
    expect(mergeSettings({ danmaku: { hoverPause: false } }).danmaku.hoverPause).toBe(false)
    for (const invalid of [null, 'false', 0, {}, []]) {
      expect(mergeSettings({ danmaku: { hoverPause: invalid } } as unknown).danmaku.hoverPause).toBe(true)
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, danmaku: { ...DEFAULT_SETTINGS.danmaku, hoverPause: false } }, storage)
    expect(loadSettings(storage).danmaku.hoverPause).toBe(false)
  })

  it('returns defaults for an empty or absent blob', () => {
    expect(mergeSettings({})).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings(undefined)).toEqual(DEFAULT_SETTINGS)
  })

  it('keeps valid values', () => {
    const merged = mergeSettings({
      volume: { official: 0.4, commentary: 0.8 },
      audioRole: 'official',
      smallStepSeconds: 0.25,
      largeStepSeconds: 10,
      sidebarVisible: false,
      autoSyncEnabled: true,
      autoSyncIntervalSeconds: 60,
      detectWindowSeconds: 2,
    })
    expect(merged.volume).toEqual({ official: 0.4, commentary: 0.8 })
    expect(merged.audioRole).toBe('official')
    expect(merged.smallStepSeconds).toBe(0.25)
    expect(merged.largeStepSeconds).toBe(10)
    expect(merged.sidebarVisible).toBe(false)
    expect(merged.autoSyncEnabled).toBe(true)
    expect(merged.autoSyncIntervalSeconds).toBe(60)
    expect(merged.detectWindowSeconds).toBe(2)
  })

  it('defaults auto-switch commentary off and return-to-official on, and repairs malformed values', () => {
    expect(DEFAULT_SETTINGS.autoSwitchCommentary).toBe(false)
    expect(DEFAULT_SETTINGS.autoSwitchBackToOfficial).toBe(true)
    expect(mergeSettings({})).toMatchObject({
      autoSwitchCommentary: false,
      autoSwitchBackToOfficial: true,
    })
    expect(mergeSettings({ autoSwitchCommentary: true, autoSwitchBackToOfficial: false })).toMatchObject({
      autoSwitchCommentary: true,
      autoSwitchBackToOfficial: false,
    })
    for (const bad of [null, 'true', 1, {}, []]) {
      expect(mergeSettings({ autoSwitchCommentary: bad, autoSwitchBackToOfficial: bad } as unknown)).toMatchObject({
        autoSwitchCommentary: false,
        autoSwitchBackToOfficial: true,
      })
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, autoSwitchCommentary: true, autoSwitchBackToOfficial: false }, storage)
    expect(loadSettings(storage)).toMatchObject({
      autoSwitchCommentary: true,
      autoSwitchBackToOfficial: false,
    })
  })

  it('defaults autoSwitchSensitivity to balanced, clamps/snaps custom values, and repairs malformed blobs', () => {
    expect(DEFAULT_SETTINGS.autoSwitchSensitivity).toEqual({
      preset: 'balanced',
      visual: 50,
      divergeSeconds: 6,
      recoverSeconds: 3,
    })
    expect(mergeSettings({}).autoSwitchSensitivity).toEqual(DEFAULT_SETTINGS.autoSwitchSensitivity)
    expect(mergeSettings({
      autoSwitchSensitivity: { preset: 'sensitive', visual: 80, divergeSeconds: 4.5, recoverSeconds: 2.5 },
    }).autoSwitchSensitivity).toEqual({
      preset: 'sensitive',
      visual: 80,
      divergeSeconds: 4.5,
      recoverSeconds: 2.5,
    })
    // Clamping & 0.5 s step snapping for custom bounds
    expect(mergeSettings({
      autoSwitchSensitivity: { preset: 'custom', visual: 140, divergeSeconds: 1.2, recoverSeconds: 12.8 },
    }).autoSwitchSensitivity).toEqual({
      preset: 'custom',
      visual: 100,
      divergeSeconds: 2,
      recoverSeconds: 10,
    })
    expect(mergeSettings({
      autoSwitchSensitivity: { preset: 'custom', visual: -15, divergeSeconds: 4.74, recoverSeconds: 2.26 },
    }).autoSwitchSensitivity).toEqual({
      preset: 'custom',
      visual: 0,
      divergeSeconds: 4.5,
      recoverSeconds: 2.5,
    })
    for (const bad of [null, 'sensitive', 42, [], { preset: 'invalid', visual: Number.NaN, divergeSeconds: 'x', recoverSeconds: null }]) {
      expect(mergeSettings({ autoSwitchSensitivity: bad } as unknown).autoSwitchSensitivity)
        .toEqual(DEFAULT_SETTINGS.autoSwitchSensitivity)
    }
    const storage = fakeStorage()
    saveSettings({
      ...DEFAULT_SETTINGS,
      autoSwitchSensitivity: { preset: 'custom', visual: 75, divergeSeconds: 4, recoverSeconds: 1.5 },
    }, storage)
    expect(loadSettings(storage).autoSwitchSensitivity).toEqual({
      preset: 'custom',
      visual: 75,
      divergeSeconds: 4,
      recoverSeconds: 1.5,
    })
  })

  it('enables liveAutoDriftCatchup by default, persists explicit toggles, and repairs malformed values', () => {
    expect(DEFAULT_SETTINGS.liveAutoDriftCatchup).toBe(true)
    expect(mergeSettings({}).liveAutoDriftCatchup).toBe(true)
    expect(mergeSettings({ liveAutoDriftCatchup: false }).liveAutoDriftCatchup).toBe(false)
    for (const bad of [null, 'false', 0, {}, []]) {
      expect(mergeSettings({ liveAutoDriftCatchup: bad } as unknown).liveAutoDriftCatchup).toBe(true)
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, liveAutoDriftCatchup: false }, storage)
    expect(loadSettings(storage).liveAutoDriftCatchup).toBe(false)
  })

  it('hides manual adjustment controls by default, persists explicit toggles, and repairs malformed values', () => {
    expect(DEFAULT_SETTINGS.showManualAdjustControls).toBe(false)
    expect(mergeSettings({}).showManualAdjustControls).toBe(false)
    expect(mergeSettings({ showManualAdjustControls: true }).showManualAdjustControls).toBe(true)
    for (const bad of [null, 'true', 1, {}, []]) {
      expect(mergeSettings({ showManualAdjustControls: bad } as unknown).showManualAdjustControls).toBe(false)
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, showManualAdjustControls: true }, storage)
    expect(loadSettings(storage).showManualAdjustControls).toBe(true)
  })

  it('migrates legacy YouTube quality settings into global autoHighestQuality cleanly', () => {
    expect(DEFAULT_SETTINGS.autoHighestQuality).toBe(true)
    expect(DEFAULT_SETTINGS.preferAdaptive).toBe(true)
    expect(DEFAULT_SETTINGS.youtubeDefaultQuality).toBe('highest')
    expect(mergeSettings({})).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
    expect(mergeSettings({ preferAdaptive: 'true' })).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
    expect(mergeSettings({ preferAdaptive: true })).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
    expect(mergeSettings({ preferAdaptive: false })).toMatchObject({ autoHighestQuality: false, preferAdaptive: false, youtubeDefaultQuality: '1080p' })
    expect(mergeSettings({ youtubeDefaultQuality: 'highest' })).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
    expect(mergeSettings({ youtubeDefaultQuality: '1440p' })).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
    expect(mergeSettings({ youtubeDefaultQuality: '1080p' })).toMatchObject({ autoHighestQuality: false, preferAdaptive: false, youtubeDefaultQuality: '1080p' })
    expect(mergeSettings({ youtubeDefaultQuality: '4k' })).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
    expect(mergeSettings({ autoHighestQuality: false, youtubeDefaultQuality: 'highest', preferAdaptive: true })).toMatchObject({
      autoHighestQuality: false, preferAdaptive: false, youtubeDefaultQuality: '1080p',
    })
  })

  it('drops removed douyuWrites from legacy stored settings without re-persisting it', () => {
    expect(DEFAULT_SETTINGS).not.toHaveProperty('douyuWrites')
    expect(mergeSettings({ douyuWrites: false })).not.toHaveProperty('douyuWrites')
    expect(mergeSettings({ douyuWrites: true })).not.toHaveProperty('douyuWrites')
    const storage = fakeStorage(JSON.stringify({ douyuWrites: false, sidebarVisible: false }))
    const settings = loadSettings(storage)
    expect(settings).not.toHaveProperty('douyuWrites')
    expect(settings.sidebarVisible).toBe(false)
    saveSettings(settings, storage)
    expect(JSON.parse(storage.value!)).not.toHaveProperty('douyuWrites')
  })

  it('drops removed visual preferences while preserving existing danmaku settings', () => {
    expect(mergeSettings({ danmaku: {
      localPhantomIdentity: true, localPhantomUid: '42', localGlowstickToRocket: true,
      fontSize: 30, filter: { blockedUsers: ['旧用户'] },
    } }).danmaku).toEqual({
      ...DEFAULT_SETTINGS.danmaku, fontSize: 30,
      filter: { ...DEFAULT_SETTINGS.danmaku.filter, blockedUsers: ['旧用户'] },
    })
  })

  it('clamps volumes into 0..1 instead of rejecting the blob', () => {
    const merged = mergeSettings({ volume: { official: 4, commentary: -2 } })
    expect(merged.volume).toEqual({ official: 1, commentary: 0 })
  })

  it('falls back when a number is not a number', () => {
    // A single bad field must not cost the neighbouring good ones.
    const merged = mergeSettings({
      volume: { official: 'loud', commentary: Number.NaN },
      danmaku: { fontSize: 'big', speed: Number.POSITIVE_INFINITY },
    } as unknown)
    expect(merged.volume).toEqual(DEFAULT_SETTINGS.volume)
    expect(merged.danmaku.fontSize).toBe(DEFAULT_SETTINGS.danmaku.fontSize)
    expect(merged.danmaku.speed).toBe(DEFAULT_SETTINGS.danmaku.speed)
  })

  it('rejects enum values it does not know', () => {
    expect(mergeSettings({
      audioRole: 'both',
      smallStepSeconds: 'tiny',
      danmaku: { area: 'everywhere' },
    } as unknown)).toMatchObject({
      audioRole: 'commentary',
      smallStepSeconds: DEFAULT_SETTINGS.smallStepSeconds,
      danmaku: { area: DEFAULT_SETTINGS.danmaku.area, maxLines: 0 },
    })
  })

  it('normalizes custom danmaku maxLines while keeping 0 as unlimited for legacy blobs', () => {
    expect(DEFAULT_SETTINGS.danmaku.maxLines).toBe(0)
    expect(mergeSettings({ danmaku: { area: 'quarter' } }).danmaku.maxLines).toBe(0)
    expect(mergeSettings({ danmaku: { maxLines: 3 } }).danmaku.maxLines).toBe(3)
    expect(mergeSettings({ danmaku: { maxLines: 4.6 } }).danmaku.maxLines).toBe(5)
    expect(mergeSettings({ danmaku: { maxLines: -2 } }).danmaku.maxLines).toBe(0)
    expect(mergeSettings({ danmaku: { maxLines: 9999 } }).danmaku.maxLines).toBe(500)
    for (const bad of [null, '3', true, Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      expect(mergeSettings({ danmaku: { maxLines: bad } } as unknown).danmaku.maxLines).toBe(0)
    }
  })

  it('only accepts the two offered detection windows', () => {
    // The sync design offers 2 s and 3 s; 5 came from a bad blob, not from the UI.
    expect(mergeSettings({ detectWindowSeconds: 2 }).detectWindowSeconds).toBe(2)
    expect(mergeSettings({ detectWindowSeconds: 5 }).detectWindowSeconds).toBe(3)
    expect(mergeSettings({ detectWindowSeconds: 'fast' } as unknown).detectWindowSeconds).toBe(3)
  })

  it('drops non-string entries from the danmaku filter lists', () => {
    const merged = mergeSettings({
      danmaku: { filter: { blockedPatterns: ['广告', 42, null], blockedUsers: 'nope' } },
    } as unknown)
    expect(merged.danmaku.filter.blockedPatterns).toEqual(['广告'])
    expect(merged.danmaku.filter.blockedUsers).toEqual([])
  })

  it('never shares mutable structure with the defaults', () => {
    // A merged object that aliased DEFAULT_SETTINGS would let one session's edit leak
    // into the next `mergeSettings({})`.
    const merged = mergeSettings({})
    merged.volume.official = 0.5
    merged.danmaku.filter.blockedPatterns.push('x')
    expect(DEFAULT_SETTINGS.volume.official).toBe(0)
    expect(DEFAULT_SETTINGS.danmaku.filter.blockedPatterns).toEqual([])
  })
})

describe('loadSettings', () => {
  it.each([
    ['style-pack', 'frame-hash'],
    ['basic', 'frame-hash'],
    ['frame-hash', 'frame-hash'],
    ['audio', 'audio'],
  ])('reads stored %s as %s without rewriting the saved blob', (recognitionMode, expectedMode) => {
    const saved = JSON.stringify({ recognitionMode, autoSyncEnabled: true })
    const storage = fakeStorage(saved)
    expect(loadSettings(storage)).toMatchObject({ recognitionMode: expectedMode, autoSyncEnabled: true })
    expect(storage.value).toBe(saved)
  })

  it('reads a stored blob through the merge', () => {
    const storage = fakeStorage(JSON.stringify({ largeStepSeconds: 15, volume: { official: 9 } }))
    const settings = loadSettings(storage)
    expect(settings.largeStepSeconds).toBe(15)
    expect(settings.volume.official).toBe(1)
  })

  it('falls back to defaults on corrupt JSON', () => {
    expect(loadSettings(fakeStorage('{"volume":'))).toEqual(DEFAULT_SETTINGS)
  })

  it('falls back to defaults when storage throws', () => {
    // Private-mode browsers throw on access rather than returning null.
    const hostile: SettingsStorage = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('denied')
      },
    }
    expect(loadSettings(hostile)).toEqual(DEFAULT_SETTINGS)
  })

  it('round-trips through save', () => {
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, recognitionMode: 'frame-hash', smallStepSeconds: 0.1 }, storage)
    const restored = loadSettings(storage)
    expect(restored.recognitionMode).toBe('frame-hash')
    expect(restored.smallStepSeconds).toBe(0.1)
  })

  it('persists an explicitly enabled adaptive preference with the existing settings blob', () => {
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, preferAdaptive: true }, storage)
    expect(loadSettings(storage).preferAdaptive).toBe(true)
  })

  it('does not persist removed preferences when saving settings from an older version', () => {
    const storage = fakeStorage(JSON.stringify({ danmaku: {
      localPhantomIdentity: true, localPhantomUid: '42', localGlowstickToRocket: true, opacity: 0.5,
    } }))
    const settings = loadSettings(storage)
    saveSettings(settings, storage)
    expect(JSON.parse(storage.value!).danmaku).toEqual({ ...DEFAULT_SETTINGS.danmaku, opacity: 0.5 })
  })
})

describe('saveSettings', () => {
  it('swallows a write failure rather than interrupting playback', () => {
    const full: SettingsStorage = {
      getItem: () => null,
      setItem() {
        throw new Error('QuotaExceededError')
      },
    }
    expect(() => saveSettings(DEFAULT_SETTINGS, full)).not.toThrow()
  })
})

describe('youtubeResolveQuality', () => {
  it('maps 1080p to a strict 1080p non-adaptive cap while preserving 1440p and highest adaptive preferences', () => {
    expect(youtubeResolveQuality({ youtubeDefaultQuality: '1080p', preferAdaptive: false })).toEqual({
      quality: '1080p',
      preferAdaptive: false,
    })
    expect(youtubeResolveQuality({ youtubeDefaultQuality: '1080p', preferAdaptive: true })).toEqual({
      quality: '1080p',
      preferAdaptive: false,
    })
    expect(youtubeResolveQuality({ youtubeDefaultQuality: '1440p', preferAdaptive: true })).toEqual({
      quality: '1440p',
      preferAdaptive: true,
    })
    expect(youtubeResolveQuality({ youtubeDefaultQuality: 'highest', preferAdaptive: true })).toEqual({
      preferAdaptive: true,
    })
  })
})

describe('performanceMode setting', () => {
  it('defaults to false, persists cleanly, and falls back to false on invalid stored values', () => {
    const storage = fakeStorage()
    expect(loadSettings(storage).performanceMode).toBe(false)
    saveSettings({ ...DEFAULT_SETTINGS, performanceMode: true }, storage)
    expect(loadSettings(storage).performanceMode).toBe(true)
    for (const invalid of [null, 'true', 1, {}, []]) {
      expect(mergeSettings({ performanceMode: invalid }).performanceMode).toBe(false)
    }
  })
})

describe('bufferRetentionSeconds setting', () => {
  it('defaults to 180 s, clamps out-of-range values to 30..600 s, rounds fractional inputs, and repairs invalid types', () => {
    const storage = fakeStorage()
    expect(DEFAULT_SETTINGS.bufferRetentionSeconds).toBe(180)
    expect(loadSettings(storage).bufferRetentionSeconds).toBe(180)

    saveSettings({ ...DEFAULT_SETTINGS, bufferRetentionSeconds: 300 }, storage)
    expect(loadSettings(storage).bufferRetentionSeconds).toBe(300)

    expect(mergeSettings({ bufferRetentionSeconds: 30 }).bufferRetentionSeconds).toBe(30)
    expect(mergeSettings({ bufferRetentionSeconds: 600 }).bufferRetentionSeconds).toBe(600)
    expect(mergeSettings({ bufferRetentionSeconds: 10 }).bufferRetentionSeconds).toBe(30)
    expect(mergeSettings({ bufferRetentionSeconds: 1200 }).bufferRetentionSeconds).toBe(600)
    expect(mergeSettings({ bufferRetentionSeconds: 120.4 }).bufferRetentionSeconds).toBe(120)
    expect(mergeSettings({ bufferRetentionSeconds: 120.6 }).bufferRetentionSeconds).toBe(121)

    for (const invalid of [null, undefined, '300', true, Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      expect(mergeSettings({ bufferRetentionSeconds: invalid }).bufferRetentionSeconds).toBe(180)
    }
  })
})
