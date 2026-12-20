/**
 * Persisted UI settings.
 *
 * These are preferences, not state: volumes, danmaku appearance, manual offset step sizes.
 * They survive a reload; nothing about the current session (sources, offset, playback
 * position) belongs here.
 *
 * Every read goes through `mergeSettings`, so a stored blob written by an older build —
 * or hand-edited, or truncated — yields defaults for whatever it cannot supply instead
 * of an app that will not start.
 */

import type { DanmakuArea } from '../core/danmakuLanes'
import { DEFAULT_FILTER_SETTINGS, type DanmakuFilterSettings } from '../core/danmakuFilter'
import type { RoiRect } from '../core/profileSchema'
import {
  DEFAULT_BUFFER_RETENTION_SECONDS,
  normalizeBufferRetentionSeconds,
  type SourceRole,
} from '../core/types'
import { normalizeBasicClockMemory, type BasicClockMemoryEntry } from '../core/basicClockMemory'
import {
  DEFAULT_AUTO_SWITCH_SENSITIVITY,
  normalizeAutoSwitchSensitivity,
  type AutoSwitchSensitivitySettings,
} from '../sync/autoSwitchCommentary'
import { DEFAULT_SHORTCUTS, normalizeShortcuts, type ShortcutBindings } from './shortcuts'
import { DEFAULT_DOCK_LAYOUT, normalizeDockLayout, type DockLayoutSettings } from '../studio/dockCustomization'

export const SETTINGS_KEY = 'stream-sync.settings.v1'

export type CameraUpscaleTier = 'off' | 'performance' | 'quality'
/** Default YouTube live stream target quality. */
export type YouTubeDefaultQuality = '1080p' | '1440p' | 'highest'
/** Previous saved mode values are normalized to frame-hash when settings are loaded. */
export type RecognitionMode = 'frame-hash' | 'audio'

export interface DanmakuSettings {
  enabled: boolean
  fontSize: number
  /** Scroll speed in px/s. */
  speed: number
  opacity: number
  area: DanmakuArea
  /** Explicit upper bound on visible danmaku lines; 0 means unlimited (follow `area`). */
  maxLines: number
  /** Fraction of incoming messages to keep, 0..1. */
  density: number
  filter: DanmakuFilterSettings
  /** Viewers' gift notices in the chat list. Off by default: in a busy room they bury the chat. */
  showGifts: boolean
  /** Float scrolling danmaku above the streamer camera overlay so the camera does not block text. */
  danmakuOverCamera: boolean
  /** Pause a scrolling danmaku and open its hover menu when the pointer rests over it. */
  hoverPause: boolean
}

export interface AppSettings {
  volume: Record<'official' | 'commentary', number>
  muted: Record<'official' | 'commentary', boolean>
  /** Which source's audio is unmuted by default. */
  audioRole: 'official' | 'commentary'
  /** Step of the inner ◀ / ▶ buttons, seconds. */
  smallStepSeconds: number
  /** Step of the outer ◀◀ / ▶▶ buttons, seconds; never below the small step. */
  largeStepSeconds: number
  shortcutsEnabled: boolean
  shortcuts: ShortcutBindings
  danmaku: DanmakuSettings
  autoSyncEnabled: boolean
  autoSyncIntervalSeconds: number
  /** Automatically switch to commentary when aligned streams diverge for a sustained period. */
  autoSwitchCommentary: boolean
  /** Automatically return to official once diverged streams consistently match again. */
  autoSwitchBackToOfficial: boolean
  /** Sensitivity preset and custom fine-tuning parameters for automatic commentary switching. */
  autoSwitchSensitivity: AutoSwitchSensitivitySettings
  /** Imperceptibly catch up small live-stream drift via micro playbackRate nudging. */
  liveAutoDriftCatchup: boolean
  /** Show the manual alignment nudge/readout capsule in the player dock. Hidden by default; shortcuts stay active. */
  showManualAdjustControls: boolean
  recognitionMode: RecognitionMode
  /** A favourite going live also raises a system notification, besides the card in the window. */
  savedRoomSystemNotice: boolean
  frameHashRegions: Record<SourceRole, RoiRect>
  frameHashMasks: RoiRect[]
  basicClockRoi: RoiRect | null
  basicClockMemory: BasicClockMemoryEntry[]
  detectWindowSeconds: number
  seekThresholdSeconds: number
  /** Local DVR buffer retention window (seconds), applied on next stream load; sync offset limits follow this. */
  bufferRetentionSeconds: number
  sidebarVisible: boolean
  /** Global default quality preference: true picks highest available across platforms; false caps auto-load to <=1080p/standard original. */
  autoHighestQuality: boolean
  /** Extreme-load / low-end performance mode: caps newly opened extra split streams' default quality and simplifies danmaku text shadows. */
  performanceMode: boolean
  /** Legacy synchronized flag retained for serialized settings compatibility. */
  preferAdaptive: boolean
  /** Legacy synchronized YouTube preference retained for serialized settings compatibility. */
  youtubeDefaultQuality: YouTubeDefaultQuality
  cameraUpscale: CameraUpscaleTier
  /** Custom ordering and visibility for buttons on the right side of the player dock. */
  dockLayout: DockLayoutSettings
}

export const DEFAULT_SETTINGS: AppSettings = {
  // The common watching mode in the player layout: official picture, commentary audio.
  volume: { official: 0, commentary: 1 },
  muted: { official: true, commentary: false },
  audioRole: 'commentary',
  smallStepSeconds: 0.5,
  largeStepSeconds: 5,
  shortcutsEnabled: true,
  shortcuts: DEFAULT_SHORTCUTS,
  danmaku: {
    enabled: true,
    fontSize: 24,
    speed: 160,
    opacity: 0.9,
    area: 'half',
    maxLines: 0,
    density: 1,
    filter: { ...DEFAULT_FILTER_SETTINGS },
    showGifts: false,
    danmakuOverCamera: true,
    hoverPause: true,
  },
  autoSyncEnabled: false,
  autoSyncIntervalSeconds: 30,
  autoSwitchCommentary: false,
  autoSwitchBackToOfficial: true,
  autoSwitchSensitivity: { ...DEFAULT_AUTO_SWITCH_SENSITIVITY },
  liveAutoDriftCatchup: true,
  showManualAdjustControls: false,
  recognitionMode: 'frame-hash',
  savedRoomSystemNotice: true,
  frameHashRegions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
  frameHashMasks: [],
  basicClockRoi: null,
  basicClockMemory: [],
  detectWindowSeconds: 3,
  seekThresholdSeconds: 0.5,
  bufferRetentionSeconds: DEFAULT_BUFFER_RETENTION_SECONDS,
  sidebarVisible: true,
  autoHighestQuality: true,
  performanceMode: false,
  preferAdaptive: true,
  youtubeDefaultQuality: 'highest',
  cameraUpscale: 'off',
  dockLayout: { order: [...DEFAULT_DOCK_LAYOUT.order], hidden: [...DEFAULT_DOCK_LAYOUT.hidden] },
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, numeric))
}

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** A manual clock region is authoritative, so malformed saved data never becomes a crop. */
export function normalizeBasicClockRoi(value: unknown): RoiRect | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { x, y, w, h } = value as Record<string, unknown>
  if (![x, y, w, h].every(number => typeof number === 'number' && Number.isFinite(number))) return null
  const rect = { x, y, w, h } as RoiRect
  if (rect.x < 0 || rect.y < 0 || rect.w <= 0 || rect.h <= 0
    || rect.x >= 1 || rect.y >= 1 || rect.x + rect.w > 1 + 1e-9 || rect.y + rect.h > 1 + 1e-9) return null
  return { ...rect, w: Math.min(rect.w, 1 - rect.x), h: Math.min(rect.h, 1 - rect.y) }
}

function area(value: unknown): DanmakuArea {
  return value === 'quarter' || value === 'half' || value === 'full'
    ? value
    : DEFAULT_SETTINGS.danmaku.area
}

function maxLines(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SETTINGS.danmaku.maxLines
  const rounded = Math.round(value)
  if (rounded <= 0) return 0
  return Math.min(500, rounded)
}

function normalizedAutoSwitchPreset(raw: unknown): AutoSwitchSensitivitySettings {
  const normalized = normalizeAutoSwitchSensitivity(raw)
  if (normalized.preset === 'custom') return { ...DEFAULT_AUTO_SWITCH_SENSITIVITY }
  return normalized
}

/** Fill in whatever a stored blob does not supply, field by field. */
export function mergeSettings(raw: unknown): AppSettings {
  const stored = (raw ?? {}) as Partial<AppSettings>
  const danmaku = (stored.danmaku ?? {}) as Partial<DanmakuSettings>
  const filter = (danmaku.filter ?? {}) as Partial<DanmakuFilterSettings>
  const defaults = DEFAULT_SETTINGS
  const legacyRois = (raw as { basicClockRois?: Partial<Record<SourceRole, unknown>> } | null)?.basicClockRois
  const manualRoi = Object.prototype.hasOwnProperty.call(stored, 'basicClockRoi')
    ? normalizeBasicClockRoi(stored.basicClockRoi)
    : normalizeBasicClockRoi(legacyRois?.official) ?? normalizeBasicClockRoi(legacyRois?.commentary)

  const autoHighestQuality = typeof stored.autoHighestQuality === 'boolean'
    ? stored.autoHighestQuality
    : stored.youtubeDefaultQuality === '1080p'
      || (stored.youtubeDefaultQuality === undefined && stored.preferAdaptive === false)
      ? false
      : defaults.autoHighestQuality
  const preferAdaptive = autoHighestQuality
  const youtubeDefaultQuality: YouTubeDefaultQuality = autoHighestQuality ? 'highest' : '1080p'

  return {
    volume: {
      official: clamp(stored.volume?.official, 0, 1, defaults.volume.official),
      commentary: clamp(stored.volume?.commentary, 0, 1, defaults.volume.commentary),
    },
    muted: {
      official: boolean(stored.muted?.official, defaults.muted.official),
      commentary: boolean(stored.muted?.commentary, defaults.muted.commentary),
    },
    audioRole: stored.audioRole === 'official' ? 'official' : 'commentary',
    // Fixed best defaults for removed alignment fine-tuning UI controls.
    smallStepSeconds: defaults.smallStepSeconds,
    largeStepSeconds: defaults.largeStepSeconds,
    shortcutsEnabled: boolean(stored.shortcutsEnabled, defaults.shortcutsEnabled),
    shortcuts: normalizeShortcuts(stored.shortcuts),
    danmaku: {
      enabled: boolean(danmaku.enabled, defaults.danmaku.enabled),
      fontSize: clamp(danmaku.fontSize, 12, 56, defaults.danmaku.fontSize),
      speed: clamp(danmaku.speed, 40, 480, defaults.danmaku.speed),
      opacity: clamp(danmaku.opacity, 0.1, 1, defaults.danmaku.opacity),
      area: area(danmaku.area),
      maxLines: maxLines(danmaku.maxLines),
      density: clamp(danmaku.density, 0.05, 1, defaults.danmaku.density),
      filter: {
        blockedPatterns: strings(filter.blockedPatterns),
        blockedUsers: strings(filter.blockedUsers),
        maxLength: clamp(filter.maxLength, 0, 500, 0),
      },
      showGifts: boolean(danmaku.showGifts, defaults.danmaku.showGifts),
      danmakuOverCamera: boolean(danmaku.danmakuOverCamera, defaults.danmaku.danmakuOverCamera),
      hoverPause: boolean(danmaku.hoverPause, defaults.danmaku.hoverPause),
    },
    autoSyncEnabled: boolean(stored.autoSyncEnabled, defaults.autoSyncEnabled),
    // The sync design fixes the interval choices at 15/30/60 s.
    autoSyncIntervalSeconds: clamp(stored.autoSyncIntervalSeconds, 10, 600, 30),
    autoSwitchCommentary: boolean(stored.autoSwitchCommentary, defaults.autoSwitchCommentary),
    autoSwitchBackToOfficial: defaults.autoSwitchBackToOfficial,
    autoSwitchSensitivity: normalizedAutoSwitchPreset(stored.autoSwitchSensitivity),
    liveAutoDriftCatchup: defaults.liveAutoDriftCatchup,
    showManualAdjustControls: boolean(stored.showManualAdjustControls, defaults.showManualAdjustControls),
    savedRoomSystemNotice: boolean(stored.savedRoomSystemNotice, defaults.savedRoomSystemNotice),
    recognitionMode: stored.recognitionMode === 'audio' ? 'audio' : 'frame-hash',
    frameHashRegions: {
      official: normalizeBasicClockRoi(stored.frameHashRegions?.official) ?? { x: 0, y: 0, w: 1, h: 1 },
      commentary: normalizeBasicClockRoi(stored.frameHashRegions?.commentary) ?? { x: 0, y: 0, w: 1, h: 1 },
    },
    frameHashMasks: Array.isArray(stored.frameHashMasks)
      ? stored.frameHashMasks.slice(0, 8).map(normalizeBasicClockRoi).filter((r): r is RoiRect => r !== null) : [],
    basicClockRoi: manualRoi,
    basicClockMemory: normalizeBasicClockMemory(stored.basicClockMemory),
    // Only 2 s and 3 s windows are offered; anything else came from a bad blob.
    detectWindowSeconds: stored.detectWindowSeconds === 2 ? 2 : 3,
    seekThresholdSeconds: defaults.seekThresholdSeconds,
    bufferRetentionSeconds: normalizeBufferRetentionSeconds(stored.bufferRetentionSeconds, defaults.bufferRetentionSeconds),
    sidebarVisible: boolean(stored.sidebarVisible, defaults.sidebarVisible),
    autoHighestQuality,
    performanceMode: boolean(stored.performanceMode, defaults.performanceMode),
    preferAdaptive,
    youtubeDefaultQuality,
    cameraUpscale: stored.cameraUpscale === 'off' || stored.cameraUpscale === 'performance' || stored.cameraUpscale === 'quality'
      ? stored.cameraUpscale : defaults.cameraUpscale,
    dockLayout: normalizeDockLayout(stored.dockLayout),
  }
}

export type SettingsStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Reads the persisted settings snapshot if present and parseable, or null when empty/unavailable. */
export function readStoredSettings(storage?: SettingsStorage): AppSettings | null {
  const store = storage ?? safeLocalStorage()
  if (!store) return null
  try {
    const raw = store.getItem(SETTINGS_KEY)
    if (!raw) return null
    return mergeSettings(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

export function loadSettings(storage?: SettingsStorage): AppSettings {
  return readStoredSettings(storage) ?? { ...DEFAULT_SETTINGS }
}

export function saveSettings(settings: AppSettings, storage?: SettingsStorage): void {
  const store = storage ?? safeLocalStorage()
  if (!store) return
  try {
    store.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    // A full or blocked quota must not interrupt playback.
  }
}

/** Map the user's global quality preference (or legacy YouTube fields) to YouTube resolver parameters. */
export function youtubeResolveQuality(
  settings: Partial<Pick<AppSettings, 'autoHighestQuality' | 'youtubeDefaultQuality' | 'preferAdaptive'>>,
): { quality?: string; preferAdaptive?: boolean } {
  if (typeof settings.autoHighestQuality === 'boolean') {
    return settings.autoHighestQuality
      ? { preferAdaptive: true }
      : { quality: '1080p', preferAdaptive: false }
  }
  if (settings.youtubeDefaultQuality === '1080p') return { quality: '1080p', preferAdaptive: false }
  if (settings.youtubeDefaultQuality === 'highest') return { preferAdaptive: true }
  if (settings.youtubeDefaultQuality === '1440p') return { quality: '1440p', preferAdaptive: true }
  return settings.preferAdaptive === false
    ? { quality: '1080p', preferAdaptive: false }
    : { preferAdaptive: true }
}

function safeLocalStorage(): SettingsStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
